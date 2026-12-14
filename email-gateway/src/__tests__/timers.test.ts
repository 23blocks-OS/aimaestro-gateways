import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImapService } from '../imap-service.js';
import { Timers, timersMode, pruneLedger, dailySlot, weeklySlot, messageIds, buildSentReport, buildDigest, type TimersMode } from '../timers.js';
import type { HealthInput } from '../health.js';
import type { Notice } from '../amp-notify.js';
import { rawMail } from './fake-imap.js';
import { FakeMailbox, acmeRouting, AR_PASS } from './imap-fakes.js';
import { testConfig } from './helpers.js';
import type { GatewayConfig } from '../types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CREDS = { 'acme-desk': { username: 'desk@acme.example', password: 'CANARY-SECRET' } };
const T0 = Date.parse('2026-12-14T15:00:00Z'); // Monday 10:00 in New York
const CANARIES = ['CANARY-SUBJ', 'CANARY-BODY', 'canary-sender', 'CANARY-SECRET', 'CANARY-TOKEN'];
const mail = (uid: number, o: { to?: string; from?: string; ar?: string[] } = {}) => ({
  uid,
  raw: rawMail({ messageId: `<m${uid}@outside.example>`, to: o.to ?? 'sales@acme.example', from: o.from ?? 'canary-sender@outside.example', subject: 'CANARY-SUBJ', body: 'CANARY-BODY', ar: o.ar }),
});

function routingWithTimers(over: { timers?: unknown; tz?: string } = {}) {
  const r = acmeRouting();
  r.imap.timezone = over.tz ?? 'America/New_York';
  r.imap.timers = over.timers ?? {
    watchdog: { ack_within: '15m', escalate_to: ['acme-desk', 'acme-ops'] },
    postmaster_digest: { at: '07:30', to: 'acme-postmaster' },
    sent_report: { day: 'mon', at: '08:00', to: 'acme-ops' },
  };
  return r;
}

/** An IMAP service and the timers on one fixed clock; `sent` collects every AMP notice that went out. */
function setup(o: { routing?: any; mode?: TimersMode; over?: Partial<GatewayConfig>; start?: number } = {}) {
  const start = o.start ?? T0;
  const clock = { now: new Date(start) };
  const box = new FakeMailbox({ INBOX: { uidValidity: 7, messages: [] } });
  const cfg = testConfig(o.routing ?? routingWithTimers(), { mailboxCredentials: CREDS, ...o.over });
  const sent: Notice[] = [];
  const logs: string[] = [];
  const maestro = { down: false };
  const fail = { on: false };
  let timers: Timers;
  let n = 0;
  const svc = new ImapService({
    config: cfg,
    securityConfig: () => ({ operatorEmails: [] }),
    makeClient: () => box,
    deliver: async () => { if (fail.on) throw new Error('AMP route failed (500)'); return { deliveryId: `d-${++n}` }; },
    onDelivered: (email, target, result) => timers.recordDelivery(email, target, result),
    now: () => clock.now,
    log: (l) => logs.push(l),
  });
  const health = (): HealthInput => ({
    now: clock.now.getTime(), config: cfg, smtpMode: 'off', imap: svc.status(),
    outbound: { lastReadOkAt: null, retryBacklog: 0, oldestRetryAt: null }, heartbeat: null, startedAt: start,
  });
  const make = () => new Timers({
    config: cfg, mode: o.mode ?? 'live', health, now: () => clock.now, log: (l) => logs.push(l),
    send: async (x) => { if (maestro.down) throw new Error('AMP route failed (503)'); sent.push(x); },
  });
  timers = make();
  /** Tick the service and the timers every 30 s up to `min` minutes after the start */
  const runTo = async (min: number) => {
    const end = start + min * 60_000;
    while (clock.now.getTime() < end) {
      clock.now = new Date(Math.min(end, clock.now.getTime() + 30_000));
      await svc.tick();
      await timers.tick();
    }
  };
  return {
    clock, box, cfg, svc, sent, logs, maestro, fail, runTo,
    get timers() { return timers; },
    restart() { timers = make(); },
    subjects: () => sent.map((x) => `${x.to.split('@')[0]} ${x.subject}`),
  };
}

const noCanary = (text: string) => { for (const c of CANARIES) assert.ok(!text.includes(c), `${c} found in:\n${text}`); };

describe('timers never reach a mail transport (spec 5.2 case 16)', () => {
  it('nothing timers.ts imports, directly or through other modules, is outbound.ts, smtp.ts or nodemailer', () => {
    const src = path.resolve(here, '..');
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = fs.readFileSync(file, 'utf8');
      // Type-only imports are erased: they load nothing
      // Side-effect imports ("import './x.js'") load code too
      const specs = [...text.matchAll(/^\s*(?:import|export)\s+(?!type\b)(?:[^;']*?from\s+)?'([^']+)'/gm), ...text.matchAll(/\b(?:import|require)\(\s*'([^']+)'/g)];
      for (const m of specs) {
        const spec = m[1];
        assert.notStrictEqual(spec, 'nodemailer', `${path.basename(file)} imports nodemailer`);
        if (!spec.startsWith('.')) continue;
        visit(path.resolve(path.dirname(file), spec.replace(/\.js$/, '.ts')));
      }
    };
    visit(path.join(src, 'timers.ts'));
    const reached = [...seen].map((f) => path.relative(src, f));
    assert.ok(reached.includes('amp-notify.ts') && reached.includes('health.ts'), reached.join(', '));
    for (const banned of ['outbound.ts', 'smtp.ts']) assert.ok(!reached.includes(banned), `timers.ts reaches ${banned}: ${reached.join(', ')}`);
  });
});

describe('timers mode', () => {
  it('live when either transport is live, shadow when either is shadow, else off', () => {
    assert.strictEqual(timersMode('live', 'off'), 'live');
    assert.strictEqual(timersMode('shadow', 'live'), 'live');
    assert.strictEqual(timersMode('off', 'shadow'), 'shadow');
    assert.strictEqual(timersMode('off', 'off'), 'off');
  });
});

describe('urgent watchdog (spec 3.6, 5.2 case 13)', () => {
  it('an urgent mail not answered in 15 minutes escalates once to each escalate_to agent, with no subject, body or sender address', async () => {
    const s = setup();
    await s.runTo(0.5); // first run
    s.box.folders.INBOX.messages.push(mail(1, { to: 'support@acme.example' }));
    await s.runTo(5.5);
    assert.strictEqual(s.timers.state.pendingAcks.length, 1);
    await s.runTo(20);
    assert.strictEqual(s.timers.state.pendingAcks[0].escalatedAt !== null, true);
    await s.runTo(60);
    const esc = s.sent.filter((x) => x.subject.startsWith('[URGENT UNANSWERED]'));
    assert.deepStrictEqual(esc.map((x) => x.to), ['acme-desk@acme.aimaestro.local', 'acme-ops@acme.aimaestro.local'], 'once, to each agent');
    assert.strictEqual(esc[0].priority, 'high');
    assert.match(esc[0].message, /support@acme\.example/);
    assert.match(esc[0].message, /Sender domain: outside\.example/);
    assert.match(esc[0].message, /Agent: acme-support/);
    assert.match(esc[0].message, /Delivery id: d-1/);
    assert.match(esc[0].message, /Arrived: 2026-12-14T15:05/);
    noCanary(JSON.stringify(esc));
  });

  it('a sent reply whose In-Reply-To is the urgent mail clears it; another agent\'s reply or another Message-ID does not', async () => {
    const s = setup();
    await s.runTo(0.5);
    s.box.folders.INBOX.messages.push(mail(1, { to: 'support@acme.example' }));
    await s.runTo(5.5);
    s.timers.onSent('acme-sales@acme.aimaestro.local', '<m1@outside.example>');
    s.timers.onSent('acme-support@acme.aimaestro.local', '<other@outside.example>');
    s.timers.onSent('acme-support@acme.aimaestro.local', undefined);
    assert.strictEqual(s.timers.state.pendingAcks.length, 1);
    s.timers.onSent('acme-support@acme.aimaestro.local', '<M1@outside.example>');
    assert.strictEqual(s.timers.state.pendingAcks.length, 0);
    await s.runTo(30);
    assert.deepStrictEqual(s.sent.filter((x) => x.subject.startsWith('[URGENT')), []);
  });

  it('an escalation agent\'s reply also clears it', async () => {
    const s = setup();
    await s.runTo(0.5);
    s.box.folders.INBOX.messages.push(mail(1, { to: 'support@acme.example' }));
    await s.runTo(5.5);
    s.timers.onSent('acme-ops@acme.aimaestro.local', 'm1@outside.example');
    assert.strictEqual(s.timers.state.pendingAcks.length, 0);
  });

  it('nothing is recorded or escalated for a non-urgent alias', async () => {
    const s = setup();
    await s.runTo(0.5);
    s.box.folders.INBOX.messages.push(mail(1, { to: 'sales@acme.example' }));
    await s.runTo(40);
    assert.strictEqual(s.timers.state.pendingAcks.length, 0);
    assert.deepStrictEqual(s.sent.filter((x) => x.subject.startsWith('[URGENT')), []);
  });

  it('a pending ack survives a restart; one older than 7 days is dropped and counted', async () => {
    const s = setup();
    await s.runTo(0.5);
    s.box.folders.INBOX.messages.push(mail(1, { to: 'support@acme.example' }));
    await s.runTo(5.5);
    s.restart();
    assert.strictEqual(s.timers.state.pendingAcks.length, 1);
    s.clock.now = new Date(T0 + 8 * 24 * 3_600_000);
    await s.timers.tick();
    assert.strictEqual(s.timers.state.pendingAcks.length, 0);
    assert.ok(s.logs.some((l) => /still unanswered after 7 days: dropped/.test(l)));
  });

  it('shadow: nothing is sent', async () => {
    const s = setup({ mode: 'shadow', over: { imapMode: 'shadow' } });
    await s.runTo(0.5);
    s.box.folders.INBOX.messages.push(mail(1, { to: 'support@acme.example' }));
    await s.runTo(40);
    assert.deepStrictEqual(s.sent, []);
  });
});

describe('alarms (spec 3.13, 5.2 case 14)', () => {
  it('polling failed: one alarm per outage to every escalate_to agent, one recovery message', async () => {
    const s = setup();
    await s.runTo(0.5);
    s.box.connectError = new Error('ECONNRESET');
    await s.runTo(60);
    s.box.connectError = null;
    await s.runTo(100);
    assert.deepStrictEqual(s.subjects().filter((x) => /polling/.test(x)), [
      'acme-desk [ALARM] polling failed: acme-desk', 'acme-ops [ALARM] polling failed: acme-desk',
      'acme-desk [RECOVERED] polling failed: acme-desk', 'acme-ops [RECOVERED] polling failed: acme-desk',
    ]);
    const alarm = s.sent.find((x) => x.subject.startsWith('[ALARM]'))!;
    assert.strictEqual(alarm.priority, 'high');
    assert.strictEqual((alarm.context as any).alarm, 'polling-failed');
  });

  it('cursor stuck: one alarm while mail waits, recovered when it moves', async () => {
    const s = setup(); // max_send_retries 5: the mail is dead-lettered at the 5th poll
    await s.runTo(0.5);
    s.box.folders.INBOX.messages.push(mail(1));
    s.fail.on = true;
    await s.runTo(40);
    const subjects = s.subjects().filter((x) => x.startsWith('acme-ops'));
    assert.deepStrictEqual(subjects.filter((x) => /cursor stuck/.test(x)), ['acme-ops [ALARM] cursor stuck: acme-desk', 'acme-ops [RECOVERED] cursor stuck: acme-desk']);
    // and the dead letter that freed it: one alarm for that mail
    const dead = s.sent.filter((x) => x.to.startsWith('acme-ops') && /dead letter/.test(x.subject));
    assert.strictEqual(dead.length, 1);
    assert.match(dead[0].message, /folder INBOX, group sales, UID 1, Message-ID hash [0-9a-f]{12}: delivery failed 5 times/);
    noCanary(JSON.stringify(s.sent));
  });

  it('a first start (no timers.json) takes the dead letters already in the IMAP state as seen', async () => {
    const r = routingWithTimers();
    r.imap.mailboxes['acme-desk'].max_send_retries = 1;
    const s = setup({ routing: r });
    await s.runTo(0.5);
    s.box.folders.INBOX.messages.push(mail(1));
    s.fail.on = true;
    await s.svc.tick(); // no timers tick: the dead letter exists before the timers ever ran
    s.clock.now = new Date(T0 + 6 * 60_000);
    await s.svc.tick();
    assert.strictEqual(s.svc.status().mailboxes[0].st!.deadLetters.length, 1);
    fs.rmSync(path.join(s.cfg.stateDir, 'timers.json'), { force: true });
    fs.rmSync(path.join(s.cfg.stateDir, 'timers.json.bak'), { force: true });
    s.restart();
    await s.timers.tick();
    assert.deepStrictEqual(s.sent.filter((x) => /dead letter/.test(x.subject)), []);
  });

  it('a dead letter is alarmed once per mail, also across a restart', async () => {
    const s = setup({ routing: (() => { const r = routingWithTimers(); r.imap.mailboxes['acme-desk'].max_send_retries = 1; return r; })() });
    await s.runTo(0.5);
    s.box.folders.INBOX.messages.push(mail(1), mail(2));
    s.fail.on = true;
    await s.runTo(6);
    s.restart();
    await s.runTo(75); // past the hourly limit, so a mail alarmed twice would show
    const dead = s.sent.filter((x) => x.to.startsWith('acme-desk') && /dead letter/.test(x.subject));
    assert.deepStrictEqual(dead.map((x) => [...x.message.matchAll(/UID (\d+)/g)].map((m) => m[1])), [['1', '2']], 'both mails, in one alarm, once');
  });

  it('dead-letter alarms: a wrong-shaped saved entry or a clock set back never stops them', async () => {
    const r = routingWithTimers();
    r.imap.mailboxes['acme-desk'].max_send_retries = 1;
    const s = setup({ routing: r });
    await s.runTo(0.5);
    const file = path.join(s.cfg.stateDir, 'timers.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    saved.deadLetterAlarm = { 'acme-desk': 5 };
    saved.deadLettersSeen = { 'acme-desk': 7 };
    fs.writeFileSync(file, JSON.stringify(saved));
    s.restart();
    s.fail.on = true;
    s.box.folders.INBOX.messages.push(mail(1));
    await s.runTo(6);
    const dead = () => s.sent.filter((x) => x.to.startsWith('acme-desk') && /dead letter/.test(x.subject));
    assert.strictEqual(dead().length, 1, 'the bad entry started over');
    // The clock was a day ahead when the last alarm went out and has been set back: the next one is not held a day
    s.timers.state.deadLetterAlarm!['acme-desk'].lastAt = T0 + 24 * 3600_000;
    s.box.folders.INBOX.messages.push(mail(2));
    await s.runTo(12);
    assert.strictEqual(dead().length, 2, 'not held until the clock catches up');
  });

  it('dead-letter alarms: at most one per mailbox per hour, the rest counted into the next one', async () => {
    const r = routingWithTimers();
    r.imap.mailboxes['acme-desk'].max_send_retries = 1;
    const s = setup({ routing: r });
    await s.runTo(0.5);
    s.fail.on = true;
    for (let i = 1; i <= 14; i++) s.box.folders.INBOX.messages.push(mail(i));
    await s.runTo(6); // 14 dead letters at once: one alarm, 10 listed, 4 counted
    for (let i = 15; i <= 16; i++) s.box.folders.INBOX.messages.push(mail(i));
    await s.runTo(30); // two more inside the hour: no alarm yet
    const dead = () => s.sent.filter((x) => x.to.startsWith('acme-desk') && /dead letter/.test(x.subject));
    assert.strictEqual(dead().length, 1);
    assert.match(dead()[0].message, /14 dead letters: .*and 4 more/);
    await s.runTo(70); // the hour is over: one alarm with the two that waited
    assert.strictEqual(dead().length, 2);
    assert.match(dead()[1].message, /2 dead letters: .*UID 15.*UID 16/);
    noCanary(JSON.stringify(s.sent));
  });

  it('UIDVALIDITY changed: one alarm per cursor that saw it, nothing replayed', async () => {
    const s = setup();
    await s.runTo(0.5);
    s.box.folders.INBOX.uidValidity = 8;
    await s.runTo(6);
    const uv = s.sent.filter((x) => x.to.startsWith('acme-ops') && /uidvalidity/.test(x.subject));
    assert.strictEqual(uv.length, 3, 'one per group cursor of the folder');
    assert.match(uv[0].message, /UIDVALIDITY 7 -> 8/);
    await s.runTo(30);
    assert.strictEqual(s.sent.filter((x) => x.to.startsWith('acme-ops') && /uidvalidity/.test(x.subject)).length, 3, 'not again');
  });

  it('mailbox stopped (a mailbox-level error, a refused first run) is alarmed once', async () => {
    const r = routingWithTimers();
    r.imap.mailboxes['acme-broken'] = { tenant: 'acme', credential: 'x', authserv_id: 'mx.example.com', groups: { g: { schedule: 'every5', default: true } } };
    const s = setup({ routing: r, over: { allowFirstRun: false } });
    await s.runTo(30);
    const stopped = s.subjects().filter((x) => x.startsWith('acme-ops') && /mailbox stopped/.test(x));
    assert.deepStrictEqual(stopped.sort(), ['acme-ops [ALARM] mailbox stopped: acme-broken', 'acme-ops [ALARM] mailbox stopped: acme-desk']);
    assert.ok(!JSON.stringify(s.sent).includes('@acme.example'), 'no alias in an alarm');
  });

  it('outbound stalled is alarmed from the same rule as /health', async () => {
    const s = setup();
    const t = new Timers({
      config: s.cfg, mode: 'live', now: () => s.clock.now, log: () => {}, send: async (x) => { s.sent.push(x); },
      health: () => ({ now: s.clock.now.getTime(), config: s.cfg, smtpMode: 'live', imap: null, outbound: { lastReadOkAt: T0, retryBacklog: 1, oldestRetryAt: T0 }, heartbeat: null, startedAt: T0 }),
    });
    s.clock.now = new Date(T0 + 31 * 60_000);
    await t.tick();
    await t.tick();
    assert.deepStrictEqual(s.subjects().filter((x) => x.startsWith('acme-ops')), ['acme-ops [ALARM] outbound stalled']);
  });

  it('AI Maestro down: alarms wait in the outbox and go out once it is back; alarms are deduplicated meanwhile', async () => {
    const s = setup();
    await s.runTo(0.5);
    s.maestro.down = true;
    s.box.connectError = new Error('ECONNRESET');
    await s.runTo(60);
    assert.deepStrictEqual(s.sent, []);
    assert.strictEqual(s.timers.state.outbox.length, 2);
    s.maestro.down = false;
    await s.runTo(61);
    assert.deepStrictEqual(s.subjects(), ['acme-desk [ALARM] polling failed: acme-desk', 'acme-ops [ALARM] polling failed: acme-desk']);
    assert.strictEqual(s.timers.state.outbox.length, 0);
  });

  it('no escalate_to: alarms are logged only', async () => {
    const s = setup({ routing: routingWithTimers({ timers: { postmaster_digest: { at: '07:30', to: 'acme-postmaster' } } }) });
    await s.runTo(0.5);
    s.box.connectError = new Error('ECONNRESET');
    await s.runTo(30);
    assert.deepStrictEqual(s.sent, []);
    assert.ok(s.logs.some((l) => l.startsWith('[ALARM] polling failed acme-desk')));
  });
});

describe('postmaster digest and sent report (spec 3.6, 5.2 case 15)', () => {
  function ledger(cfg: GatewayConfig, entries: Array<[number, string, string, string, string]>) {
    fs.mkdirSync(cfg.stateDir, { recursive: true });
    fs.writeFileSync(path.join(cfg.stateDir, 'sent-ledger.jsonl'), entries.map(([t, alias, dom, tr, st]) =>
      JSON.stringify({ time: new Date(t).toISOString(), alias, recipientDomain: dom, transport: tr, status: st, ampMessageId: 'x' })).join('\n') + '\n');
  }

  it('the digest goes to its agent once a day at 07:30 local, with the right counts and no canary', async () => {
    // Monday 2026-12-14 07:00 in New York
    const start = Date.parse('2026-12-14T12:00:00Z');
    const r = routingWithTimers();
    const s = setup({ routing: r, start });
    ledger(s.cfg, [[start - 3_600_000, 'sales@acme.example', 'outside.example', 'smtp', 'sent'], [start - 3_600_000, 'sales@acme.example', 'outside.example', 'smtp', 'failed'],
      [start - 3 * 86_400_000, 'sales@acme.example', 'old.example', 'smtp', 'sent']]);
    await s.runTo(0.5);
    s.box.folders.INBOX.messages.push(mail(1), mail(2, { to: 'security@acme.example' }), mail(3, { from: 'boss@acme.example', ar: [AR_PASS], to: 'nobody@outside.example' }),
      mail(4, { to: 'jobs@acme.example' }));
    await s.runTo(29);
    assert.deepStrictEqual(s.sent.filter((x) => x.subject.startsWith('[DIGEST]')), [], 'not before 07:30');
    await s.runTo(31);
    const d = s.sent.filter((x) => x.subject.startsWith('[DIGEST]'));
    assert.strictEqual(d.length, 1);
    assert.strictEqual(d[0].to, 'acme-postmaster@acme.aimaestro.local');
    assert.strictEqual(d[0].subject, '[DIGEST] Postmaster digest 2026-12-14');
    const m = d[0].message;
    assert.match(m, /sales@acme\.example: delivered 1 \(operator 0, external 1\)/);
    assert.match(m, /security@acme\.example: delivered 2 \(operator 0, external 2\), copies 1/);
    assert.match(m, /default: delivered 1 \(operator 0, external 1\)/);
    assert.match(m, /Held \(new \/ open \/ not recorded\): acme-away 1\/1\/0/);
    assert.match(m, /Sender domains: outside\.example 2, acme\.example 1/, 'held mail is not delivered: not counted');
    assert.match(m, /Authserv-ids seen: mx\.example\.com 1/);
    assert.match(m, /sales@acme\.example: SMTP sent 1, failed 1; Mandrill sent 0, failed 0/);
    const ctx = (d[0].context as any);
    assert.strictEqual(ctx.mailboxes['acme-desk'].groups.rest.delivered, 3, 'security 2 + default 1');
    noCanary(JSON.stringify(d));
    assert.ok(!JSON.stringify(d).includes('boss@'), 'no outside or operator address');
    await s.runTo(60 * 23);
    assert.strictEqual(s.sent.filter((x) => x.subject.startsWith('[DIGEST]')).length, 1, 'once a day');
  });

  it('a digest slot missed while the gateway was down fires once at start; the first start does not send one', async () => {
    // No escalate_to: the polling alarm of the long gap is logged only
    const s = setup({ routing: routingWithTimers({ timers: { postmaster_digest: { at: '07:30', to: 'acme-postmaster' } } }), start: Date.parse('2026-12-14T13:00:00Z') }); // 08:00 New York
    await s.timers.tick();
    assert.strictEqual(s.sent.length, 0, 'first start: the passed slot is not sent');
    // Down from Monday 08:00 to Wednesday 09:00: two slots missed, one digest
    s.clock.now = new Date('2026-12-16T14:00:00Z');
    s.restart();
    await s.timers.tick();
    await s.timers.tick();
    assert.deepStrictEqual(s.sent.map((x) => x.subject), ['[DIGEST] Postmaster digest 2026-12-16']);
  });

  it('the weekly sent report goes out on its day and time, from the ledger, with top recipient domains and no canary', async () => {
    const start = Date.parse('2026-12-14T12:00:00Z'); // Monday 07:00 New York
    const s = setup({ start });
    const day = 86_400_000;
    ledger(s.cfg, [
      ...Array.from({ length: 12 }, (_, i) => [start - day, 'sales@acme.example', `d${i}.example`, 'smtp', 'sent'] as [number, string, string, string, string]),
      [start - day, 'sales@acme.example', 'd0.example', 'smtp', 'partial'],
      [start - 2 * day, 'sales@acme.example', 'd0.example', 'mandrill', 'failed'],
      [start - 9 * day, 'support@acme.example', 'old.example', 'smtp', 'sent'],
    ]);
    await s.timers.tick();
    s.clock.now = new Date(start + 59 * 60_000);
    await s.timers.tick();
    assert.deepStrictEqual(s.sent.filter((x) => x.subject.startsWith('[REPORT]')), []);
    s.clock.now = new Date(start + 61 * 60_000);
    await s.timers.tick();
    const rep = s.sent.filter((x) => x.subject.startsWith('[REPORT]'));
    assert.strictEqual(rep.length, 1);
    assert.strictEqual(rep[0].to, 'acme-ops@acme.aimaestro.local');
    assert.match(rep[0].message, /sales@acme\.example: mandrill sent 0, failed 1; smtp sent 12, partial 1, failed 0/);
    assert.match(rep[0].message, /recipient domains: d0\.example 3, d1\.example 1/);
    assert.ok(!rep[0].message.includes('support@'), 'older than 7 days');
    assert.strictEqual(Object.keys((rep[0].context as any).aliases['sales@acme.example'].recipientDomains).length, 10, 'top 10');
    noCanary(JSON.stringify(rep));
  });

  it('the digest counts only the last 24 hours', async () => {
    const s = setup();
    await s.runTo(0.5);
    const st = s.svc.status().mailboxes[0].st!;
    const hour = (ms: number) => new Date(ms).toISOString().slice(0, 13);
    st.counters = { [hour(T0 - 2 * 3_600_000)]: { 'delivered:sales@acme.example:external': 1 }, [hour(T0 - 30 * 3_600_000)]: { 'delivered:sales@acme.example:external': 5 } };
    const ledger = [{ time: new Date(T0 - 3_600_000).toISOString(), alias: 'sales@acme.example', recipientDomain: 'a.example', transport: 'smtp', status: 'sent' },
      { time: new Date(T0 - 3 * 86_400_000).toISOString(), alias: 'sales@acme.example', recipientDomain: 'b.example', transport: 'smtp', status: 'sent' }];
    const input = { now: T0, config: s.cfg, smtpMode: 'off' as const, imap: s.svc.status(), outbound: { lastReadOkAt: null, retryBacklog: 0, oldestRetryAt: null }, heartbeat: null, startedAt: T0 };
    const d = buildDigest(T0, input, s.timers.state, ledger);
    assert.match(d.message, /sales@acme\.example: delivered 1 \(/);
    assert.match(d.message, /sales@acme\.example: SMTP sent 1, failed 0/);
  });

  it('a domain that is not domain-shaped is not shown as written', () => {
    const r = buildSentReport(T0, [{ time: new Date(T0).toISOString(), alias: 'sales@acme.example', recipientDomain: 'x CANARY-SUBJ', transport: 'smtp', status: 'sent' }]);
    noCanary(r.message);
    assert.match(r.message, /\(unreadable\) 1/);
  });
});

describe('state and ledger', () => {
  it('the sent ledger keeps 35 days, mode 0600', () => {
    const cfg = testConfig(acmeRouting());
    const file = path.join(cfg.stateDir, 'sent-ledger.jsonl');
    const day = 86_400_000;
    fs.writeFileSync(file, [T0 - 36 * day, T0 - 34 * day, T0].map((t) => JSON.stringify({ time: new Date(t).toISOString(), alias: 'a@acme.example' })).join('\n') + '\n{torn\n');
    assert.deepStrictEqual(pruneLedger(cfg.stateDir, T0), { kept: 2, dropped: 2 });
    assert.strictEqual(fs.readFileSync(file, 'utf8').trim().split('\n').length, 2);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  });

  it('the timers prune the ledger once a day, also with both mail modes off', async () => {
    const s = setup({ mode: 'off' });
    fs.writeFileSync(path.join(s.cfg.stateDir, 'sent-ledger.jsonl'), JSON.stringify({ time: new Date(T0 - 40 * 86_400_000).toISOString() }) + '\n');
    await s.timers.tick();
    assert.strictEqual(fs.readFileSync(path.join(s.cfg.stateDir, 'sent-ledger.jsonl'), 'utf8'), '');
  });

  it('timers.json lives in STATE_DIR (live) or STATE_DIR/shadow (shadow), mode 0600, with a .bak', async () => {
    const live = setup();
    await live.timers.tick();
    await live.timers.tick();
    assert.ok(fs.existsSync(path.join(live.cfg.stateDir, 'timers.json.bak')));
    assert.strictEqual(fs.statSync(path.join(live.cfg.stateDir, 'timers.json')).mode & 0o777, 0o600);
    const sh = setup({ mode: 'shadow', over: { imapMode: 'shadow' } });
    await sh.runTo(1);
    assert.ok(fs.existsSync(path.join(sh.cfg.stateDir, 'shadow', 'timers.json')));
    assert.ok(!fs.existsSync(path.join(sh.cfg.stateDir, 'timers.json')));
  });

  it('shadow: timers compute and log, send nothing', async () => {
    const s = setup({ mode: 'shadow', over: { imapMode: 'shadow' }, start: Date.parse('2026-12-14T12:00:00Z') });
    await s.runTo(0.5);
    s.box.connectError = new Error('ECONNRESET');
    await s.runTo(40);
    assert.deepStrictEqual(s.sent, []);
    assert.ok(s.logs.some((l) => /\[SHADOW\] \[TIMERS\] would send "\[ALARM\] polling failed: acme-desk" to acme-ops/.test(l)), s.logs.join('\n'));
    assert.ok(s.logs.some((l) => /would send "\[DIGEST\]/.test(l)));
  });

  it('an unreadable timers.json uses its .bak', async () => {
    const s = setup();
    s.box.folders.INBOX.messages.push();
    await s.runTo(0.5);
    s.box.folders.INBOX.messages.push(mail(1, { to: 'support@acme.example' }));
    await s.runTo(5.5);
    await s.timers.tick(); // the .bak now holds the pending ack too
    fs.writeFileSync(path.join(s.cfg.stateDir, 'timers.json'), 'garbage');
    s.restart();
    assert.strictEqual(s.timers.state.pendingAcks.length, 1);
  });
});

describe('robustness', () => {
  it('recordDelivery and onSent never throw (the mail is already with AI Maestro; a throw would deliver it again)', async () => {
    const s = setup();
    await s.runTo(0.5);
    const st = s.timers.state as any;
    st.pendingAcks = { push: () => { throw new Error('disk full'); }, filter: () => { throw new Error('disk full'); }, length: 0 };
    const email = { messageId: '<x@outside.example>', alias: 'support@acme.example', from: 'a@outside.example' } as any;
    assert.doesNotThrow(() => s.timers.recordDelivery(email, { agentName: 'acme-support', agentAddress: 'acme-support@acme.aimaestro.local', urgent: true } as any, {}));
    assert.doesNotThrow(() => s.timers.onSent('acme-support@acme.aimaestro.local', '<x@outside.example>'));
    assert.ok(s.logs.some((l) => /could not record an urgent delivery/.test(l)));
  });

  it('a timers.json of the wrong shape is not used: the .bak or an empty start', () => {
    const s = setup();
    fs.mkdirSync(s.cfg.stateDir, { recursive: true });
    fs.writeFileSync(path.join(s.cfg.stateDir, 'timers.json'), JSON.stringify({ version: 1, pendingAcks: {} }));
    s.restart();
    assert.deepStrictEqual(s.timers.state.pendingAcks, []);
    fs.writeFileSync(path.join(s.cfg.stateDir, 'timers.json'), JSON.stringify({ version: 1, alarms: null }));
    s.restart();
    assert.deepStrictEqual(s.timers.state.alarms, {});
  });

  it('dead letters of a mailbox the timers see for the first time are a baseline, not alarmed', async () => {
    const r = routingWithTimers();
    r.imap.mailboxes['acme-desk'].max_send_retries = 1;
    const s = setup({ routing: r });
    await s.runTo(0.5);
    s.box.folders.INBOX.messages.push(mail(1), mail(2));
    s.fail.on = true;
    await s.runTo(6);
    // As if the timers had run while this mailbox's state was not visible (IMAP off, a state error)
    delete s.timers.state.deadLettersSeen['acme-desk'];
    const before = s.sent.length;
    await s.timers.tick();
    assert.strictEqual(s.sent.slice(before).filter((x) => /dead letter/.test(x.subject)).length, 0);
  });
});

describe('time helpers', () => {
  it('daily and weekly slots in the configured zone, across DST', () => {
    assert.strictEqual(dailySlot(new Date('2026-12-14T12:29:00Z'), 'America/New_York', 7 * 60 + 30), '2026-12-13');
    assert.strictEqual(dailySlot(new Date('2026-12-14T12:30:00Z'), 'America/New_York', 7 * 60 + 30), '2026-12-14');
    // 2026-03-08: New York moves to EDT (UTC-4); 07:30 local is 11:30Z
    assert.strictEqual(dailySlot(new Date('2026-03-08T11:29:00Z'), 'America/New_York', 7 * 60 + 30), '2026-03-07');
    assert.strictEqual(dailySlot(new Date('2026-03-08T11:30:00Z'), 'America/New_York', 7 * 60 + 30), '2026-03-08');
    assert.strictEqual(weeklySlot(new Date('2026-12-14T12:59:00Z'), 'America/New_York', 1, 8 * 60), '2026-12-07');
    assert.strictEqual(weeklySlot(new Date('2026-12-14T13:00:00Z'), 'America/New_York', 1, 8 * 60), '2026-12-14');
    assert.strictEqual(weeklySlot(new Date('2026-12-17T13:00:00Z'), 'America/New_York', 1, 8 * 60), '2026-12-14');
  });
  it('Message-IDs are compared without brackets or case', () => {
    assert.deepStrictEqual(messageIds('<A@B.example> <c@d.example>'), ['a@b.example', 'c@d.example']);
    assert.deepStrictEqual(messageIds(' a@b.example '), ['a@b.example']);
    assert.deepStrictEqual(messageIds(undefined), []);
  });
});
