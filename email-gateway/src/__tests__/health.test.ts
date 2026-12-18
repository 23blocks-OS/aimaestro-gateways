import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { ImapService } from '../imap-service.js';
import { healthBody, mailHealth, conditions, ticksBetween, type HealthInput } from '../health.js';
import { FailureTracker } from '../failure-tracker.js';
import { Heartbeat, beatIfHealthy } from '../heartbeat.js';
import { rawMail } from './fake-imap.js';
import { FakeMailbox, acmeRouting } from './imap-fakes.js';
import { testConfig } from './helpers.js';
import { fakePlatform, platformFor, PLATFORM_CA } from './fake-platform.js';
import type { GatewayConfig } from '../types.js';

const CREDS = { 'acme-desk': { username: 'desk@acme.example', password: 'CANARY-SECRET' } };
const T0 = Date.parse('2026-12-14T15:00:00Z'); // a Monday
const m = (uid: number, to = 'sales@acme.example') => ({ uid, raw: rawMail({ messageId: `<m${uid}@outside.example>`, to, from: 'canary-sender@outside.example', subject: 'CANARY-SUBJ' }) });

/** Business-hours variant: every group polls only Mon-Fri 08:00-18:00 UTC */
function businessRouting() {
  const r = acmeRouting();
  r.imap.business_hours = { days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '08:00', end: '18:00' };
  r.imap.schedules = { every5: { every: '5m', window: 'business_hours' } };
  return r;
}

function setup(routing: any = acmeRouting(), over: Partial<GatewayConfig> = {}, start = T0) {
  const box = new FakeMailbox({ INBOX: { uidValidity: 7, messages: [] } });
  const clock = { now: new Date(start) };
  const failDeliver = { on: false };
  const cfg = testConfig(routing, { mailboxCredentials: CREDS, ...over });
  const svc = cfg.imapMode === 'off' ? null : new ImapService({
    config: cfg,
    securityConfig: () => ({ operatorEmails: [] }),
    makeClient: () => box,
    deliver: async () => { if (failDeliver.on) throw new Error('AMP route failed (500)'); },
    now: () => clock.now,
    log: () => {},
  });
  const input = (o: Partial<HealthInput> = {}): HealthInput => ({
    now: clock.now.getTime(), config: cfg, smtpMode: 'off', imap: svc ? svc.status() : null,
    outbound: { lastReadOkAt: null, retryBacklog: 0, oldestRetryAt: null }, heartbeat: null, startedAt: start, ...o,
  });
  /** Tick the service every 30 s up to `min` minutes after the start */
  const runTo = async (min: number) => {
    const end = start + min * 60_000;
    while (clock.now.getTime() < end) {
      clock.now = new Date(Math.min(end, clock.now.getTime() + 30_000));
      await svc!.tick();
    }
  };
  return { box, clock, cfg, svc, input, runTo, failDeliver };
}

describe('/health mail object and the healthy rule (spec 3.13)', () => {
  const closers: Array<() => Promise<void>> = [];
  after(async () => { for (const c of closers) await c(); });

  /** The heartbeat a failing rule must silence (spec 5.2 case 31): one tick against the fake platform */
  async function beatsWhen(input: HealthInput): Promise<number> {
    const p = await fakePlatform();
    closers.push(p.close);
    await beatIfHealthy(new Heartbeat({ platform: platformFor(p.url), everyMs: 5 * 60_000, ca: PLATFORM_CA, log: () => {} }), input);
    return p.beats.length;
  }

  it('a polling mailbox is healthy, and the heartbeat goes out', async () => {
    const s = setup();
    await s.svc!.tick();
    await s.runTo(20);
    const h = mailHealth(s.input());
    assert.deepStrictEqual(h.reasons, []);
    assert.strictEqual(h.healthy, true);
    const mb = h.mailboxes['acme-desk'] as any;
    assert.strictEqual(mb.state, 'ok');
    assert.strictEqual(mb.lastLoginOkAt, new Date(T0 + 20 * 60_000).toISOString());
    assert.deepStrictEqual(Object.keys(mb.groups).sort(), ['INBOX#rest', 'INBOX#sales', 'INBOX#support']);
    assert.strictEqual(await beatsWhen(s.input()), 1);
  });

  it('every mailbox off: healthy means a valid configuration; mailboxes show as off', async () => {
    const s = setup(acmeRouting(), { imapMode: 'off' });
    const h = mailHealth(s.input({ imap: null }));
    assert.strictEqual(h.healthy, true);
    assert.deepStrictEqual(h.mailboxes['acme-desk'], { state: 'off', errors: [] });
  });

  it('rule 1: a configuration error (mailbox level, imap section, send_as, platform) is unhealthy; /health shows the path only', async () => {
    const r = acmeRouting();
    r.imap.mailboxes['acme-broken'] = { tenant: 'acme', credential: 'x', authserv_id: 'mx.example.com', groups: { g: { schedule: 'every5', default: true } } };
    const s = setup(r);
    await s.svc!.tick();
    const h = mailHealth(s.input());
    assert.strictEqual(h.healthy, false);
    assert.deepStrictEqual(h.errors, [{ path: 'imap.mailboxes.acme-broken.host', code: 'config-error' }]);
    assert.deepStrictEqual(h.mailboxes['acme-broken'], { state: 'config-error', errors: [{ path: 'imap.mailboxes.acme-broken.host', code: 'config-error' }] });
    assert.strictEqual(await beatsWhen(s.input()), 0);

    const ok = setup();
    await ok.svc!.tick();
    const platform = mailHealth(ok.input({ config: { ...ok.cfg, platformError: 'PLATFORM_URL: must be https://' } }));
    assert.deepStrictEqual(platform.errors, [{ path: 'PLATFORM_URL', code: 'config-error' }]);
    assert.strictEqual(platform.healthy, false);

    const sa = acmeRouting();
    sa.imap.outbound = { send_as: { 'sales@acme.example': { mailbox: 'acme-desk', agents: ['acme-sales'] } } }; // the mailbox has no smtp
    const s3 = setup(sa);
    await s3.svc!.tick();
    const h3 = mailHealth(s3.input());
    assert.deepStrictEqual(h3.errors, [{ path: 'imap.outbound.send_as', code: 'config-error' }]);
    assert.ok(!JSON.stringify(h3).includes('@'), 'no alias in /health');
  });

  it('rule 2: no successful login within healthy_poll_within is unhealthy', async () => {
    const s = setup();
    await s.svc!.tick();
    s.box.connectError = Object.assign(new Error('auth'), { authenticationFailed: true });
    await s.runTo(14);
    assert.ok(!mailHealth(s.input()).reasons.includes('login-stale:acme-desk'));
    await s.runTo(16);
    const h = mailHealth(s.input());
    assert.ok(h.reasons.includes('login-stale:acme-desk'), h.reasons.join());
    assert.strictEqual((h.mailboxes['acme-desk'] as any).state, 'login-backoff');
    assert.strictEqual(await beatsWhen(s.input()), 0);
  });

  it('rule 2 outside business hours: no group is due, yet the mailbox logs in and EXAMINEs every 5 minutes and stays healthy', async () => {
    const evening = Date.parse('2026-12-14T19:00:00Z');
    const s = setup(businessRouting(), {}, evening);
    await s.svc!.tick(); // not due: the keep-alive login
    assert.strictEqual(s.box.connects, 1);
    await s.runTo(60);
    assert.strictEqual(s.box.connects, 13, 'one login every 5 minutes');
    assert.ok(s.box.opened.every((f) => f === 'INBOX'));
    const h = mailHealth(s.input());
    assert.deepStrictEqual(h.reasons, []);
    assert.strictEqual(await beatsWhen(s.input()), 1);
  });

  it('rule 3: a group whose window is open and did not poll within the limit is unhealthy (login still fine)', async () => {
    const s = setup();
    await s.svc!.tick();
    delete (s.box.folders as any).INBOX; // EXAMINE fails after a good login: the mailbox backs off, groups go stale
    await s.runTo(16);
    const h = mailHealth(s.input());
    assert.ok(!h.reasons.includes('login-stale:acme-desk'), h.reasons.join());
    assert.ok(h.reasons.includes('poll-stale:acme-desk:INBOX#sales'), h.reasons.join());
    assert.strictEqual(await beatsWhen(s.input()), 0);
  });

  it('rule 3: a closed window is not stale, and a window that just opened gets its first poll before it counts', async () => {
    const friday = Date.parse('2026-12-11T17:50:00Z');
    const s = setup(businessRouting(), {}, friday);
    await s.svc!.tick();
    await s.runTo(60 * 62 + 9.5); // across the weekend to Monday 07:59:30
    assert.deepStrictEqual(mailHealth(s.input()).reasons, [], 'closed all weekend: not stale');
    s.clock.now = new Date('2026-12-14T08:00:00Z'); // the window opens; the first poll has not run yet
    assert.deepStrictEqual(mailHealth(s.input()).reasons, [], 'just opened: not judged before its first poll');
    await s.svc!.tick();
    assert.deepStrictEqual(mailHealth(s.input()).reasons, []);
  });

  it('rule 4: a cursor that does not move while mail waits (cursor stuck) is unhealthy, and /health shows the backlog', async () => {
    const s = setup();
    await s.svc!.tick(); // first run at T0
    s.box.folders.INBOX.messages.push(m(1));
    s.failDeliver.on = true;
    await s.runTo(12);
    assert.ok(!conditions(s.input()).some((c) => c.kind === 'cursor-stuck'));
    await s.runTo(17.5);
    const h = mailHealth(s.input());
    assert.ok(h.reasons.includes('cursor-stuck:acme-desk:INBOX#sales'), h.reasons.join());
    const g = (h.mailboxes['acme-desk'] as any).groups['INBOX#sales'];
    assert.strictEqual(g.pendingUids, 1);
    assert.strictEqual(g.cursor, 0);
    assert.strictEqual(g.cursorAgeSeconds, 17.5 * 60);
    assert.strictEqual((h.mailboxes['acme-desk'] as any).groups['INBOX#rest'].pendingUids, 0, 'other groups moved past it');
    assert.strictEqual(await beatsWhen(s.input()), 0);
  });

  it('mail deleted before the poll (a UID gap below UIDNEXT) is not waiting: no backlog, no cursor-stuck', async () => {
    const s = setup();
    await s.svc!.tick();
    s.box.folders.INBOX.messages.push(m(1));
    s.box.folders.INBOX.uidNext = 5; // UIDs 2-4 were deleted before anyone read them
    await s.runTo(30);
    const h = mailHealth(s.input());
    assert.strictEqual((h.mailboxes['acme-desk'] as any).groups['INBOX#sales'].pendingUids, 0);
    assert.deepStrictEqual(h.reasons, []);
  });

  it('rule 4: polling failed (no good poll for poll_stale_after ticks, or login backoff) is unhealthy', async () => {
    const s = setup();
    await s.svc!.tick();
    s.box.connectError = new Error('ECONNRESET');
    await s.runTo(16);
    assert.ok(!conditions(s.input()).some((x) => x.kind === 'polling-failed'), 'the 15:15 tick is not missed yet (grace)');
    await s.runTo(17.5);
    let c = conditions(s.input()).find((x) => x.kind === 'polling-failed');
    assert.ok(c && /no successful poll for 3 ticks/.test(c.detail), JSON.stringify(c));
    assert.ok(mailHealth(s.input()).reasons.includes('polling-failed:acme-desk'));

    const p = setup();
    await p.svc!.tick();
    p.box.connectError = Object.assign(new Error('auth'), { authenticationFailed: true });
    await p.runTo(10.5); // three refusals: paused
    c = conditions(p.input()).find((x) => x.kind === 'polling-failed');
    assert.ok(c && /login backoff/.test(c.detail), JSON.stringify(c));
    assert.strictEqual(await beatsWhen(p.input()), 0);
  });

  it('rule 4: a stopped mailbox (first run refused) and an unreadable state file are unhealthy', async () => {
    const s = setup(acmeRouting(), { allowFirstRun: false });
    await s.svc!.tick();
    const h = mailHealth(s.input());
    assert.strictEqual((h.mailboxes['acme-desk'] as any).state, 'stopped');
    assert.ok(h.reasons.includes('mailbox-stopped:acme-desk'));
    assert.strictEqual(await beatsWhen(s.input()), 0);

    const cfg = testConfig(acmeRouting(), { mailboxCredentials: CREDS });
    fs.writeFileSync(path.join(cfg.stateDir, 'imap-state.json'), 'garbage');
    fs.writeFileSync(path.join(cfg.stateDir, 'imap-state.json.bak'), 'garbage');
    const bad = setup(acmeRouting(), { stateDir: cfg.stateDir });
    const hb = mailHealth(bad.input());
    assert.ok(hb.reasons.includes('state-error'));
    assert.deepStrictEqual(hb.mailboxes['acme-desk'], { state: 'state-error', errors: [{ path: 'state', code: 'state-error' }] });
    assert.strictEqual(await beatsWhen(bad.input()), 0);
  });

  it('rule 5: deliveries to AI Maestro failing for longer than healthy_poll_within is unhealthy (IMAP or Mandrill)', async () => {
    const s = setup(acmeRouting({ limits: { max_send_retries: 50 } }));
    await s.svc!.tick();
    s.box.folders.INBOX.messages.push(m(1, 'support@acme.example'));
    s.failDeliver.on = true;
    await s.runTo(19);
    assert.ok(!mailHealth(s.input()).reasons.includes('delivery-failing'), 'failing since 5 min: 14 min');
    await s.runTo(21);
    assert.ok(mailHealth(s.input()).reasons.includes('delivery-failing'));
    assert.strictEqual(await beatsWhen(s.input()), 0);
    s.failDeliver.on = false;
    await s.runTo(26);
    assert.ok(!mailHealth(s.input()).reasons.includes('delivery-failing'), 'one good delivery clears it');

    const md = setup(acmeRouting(), { imapMode: 'off' });
    const tracker = new FailureTracker();
    await assert.rejects(tracker.track(() => T0 - 16 * 60_000, async () => { throw new Error('AMP route failed (500)'); }));
    await assert.rejects(tracker.track(() => T0 - 60_000, async () => { throw new Error('AMP route failed (500)'); }));
    assert.ok(mailHealth(md.input({ imap: null, mandrillFailing: tracker.snapshot() })).reasons.includes('delivery-failing'), 'Mandrill failing for 16 min');
    const later = T0 + 20 * 60_000;
    assert.ok(!mailHealth(md.input({ imap: null, now: later, mandrillFailing: tracker.snapshot() })).reasons.includes('delivery-failing'), 'no failure in the last 15 min: not failing now');
    await tracker.track(() => T0, async () => 'ok');
    assert.strictEqual(tracker.snapshot(), null);
  });

  it('rule 6: with SMTP on, outbound not read within the limit or an SMTP retry older than 30 minutes is unhealthy', async () => {
    const s = setup(acmeRouting(), { imapMode: 'off' });
    const now = T0 + 20 * 60_000;
    const base = { imap: null, now, smtpMode: 'live' as const };
    assert.ok(mailHealth(s.input({ ...base })).reasons.includes('outbound-stalled'), 'never read since start, 20 min ago');
    assert.deepStrictEqual(mailHealth(s.input({ ...base, outbound: { lastReadOkAt: now - 60_000, retryBacklog: 1, oldestRetryAt: now - 29 * 60_000 } })).reasons, []);
    const old = s.input({ ...base, outbound: { lastReadOkAt: now - 60_000, retryBacklog: 1, oldestRetryAt: now - 31 * 60_000 } });
    assert.ok(mailHealth(old).reasons.includes('outbound-stalled'));
    assert.strictEqual(mailHealth(old).outbound.oldestRetrySeconds, 31 * 60);
    assert.strictEqual(await beatsWhen(old), 0);
    assert.deepStrictEqual(mailHealth(s.input({ ...base, smtpMode: 'off' })).reasons, [], 'not judged with SMTP off');
  });

  it('dead letters and held mail are shown but do not make the gateway unhealthy', async () => {
    const s = setup(acmeRouting({ limits: { max_send_retries: 3 } }));
    await s.svc!.tick();
    s.box.folders.INBOX.messages.push(m(1), m(2, 'jobs@acme.example')); // jobs -> acme-away is on hold
    s.failDeliver.on = true;
    // Failures at about 5, 10 and 15 min, then the dead letter; at 21 min the first failure is 16 min old, the last 6
    await s.runTo(21); // quiet mailbox: no later delivery ever works
    const h = mailHealth(s.input());
    const mb = h.mailboxes['acme-desk'] as any;
    assert.strictEqual(mb.deadLetters24h, 1);
    assert.strictEqual(h.reasons.includes('delivery-failing'), false, 'a dead-lettered mail no longer counts as failing');
    assert.strictEqual(mb.deadLettersOpen, 1);
    assert.strictEqual(mb.heldOpen, 1);
    assert.strictEqual(h.healthy, true, h.reasons.join());
  });

  it('/health carries no address, alias, subject, outside sender or secret', async () => {
    const s = setup(acmeRouting({ limits: { max_send_retries: 1 } }));
    await s.svc!.tick();
    s.box.folders.INBOX.messages.push(m(1));
    s.failDeliver.on = true;
    await s.runTo(30);
    const text = JSON.stringify(mailHealth(s.input()));
    for (const canary of ['@', 'CANARY-SUBJ', 'canary-sender', 'CANARY-SECRET', 'outside.example']) assert.ok(!text.includes(canary), `${canary} in ${text}`);
  });
});

describe('ticksBetween', () => {
  const tz = 'America/New_York';
  const bh = { days: [1, 2, 3, 4, 5], startMin: 8 * 60, endMin: 18 * 60 };
  it('counts wall-clock slots, only inside the window', () => {
    const s = { everyMs: 30 * 60_000, window: false };
    assert.strictEqual(ticksBetween(Date.parse('2026-12-14T15:00:00Z'), Date.parse('2026-12-14T16:29:00Z'), s, tz, null, 99), 2);
    const w = { everyMs: 60 * 60_000, window: true };
    // Friday 17:00 -> Monday 09:30 New York: Friday 17:00 is excluded (the start), Monday 08:00 and 09:00 count
    assert.strictEqual(ticksBetween(Date.parse('2026-12-11T22:00:00Z'), Date.parse('2026-12-14T14:30:00Z'), w, tz, bh, 99), 2);
  });
  it('stops at the cap', () => {
    assert.strictEqual(ticksBetween(0, 10 * 3_600_000, { everyMs: 60_000, window: false }, 'UTC', null, 3), 3);
  });
});

describe('/health carries no identity (spec 3.13, section 6 point 14)', () => {
  it('no AMP address, AI Maestro URL or tenant', () => {
    const cfg = testConfig({});
    cfg.amp = { ...cfg.amp, agentAddress: 'email-bot@acme.aimaestro.local', maestroUrl: 'http://10.9.8.7:23000', tenant: 'acme-tenant' };
    const body = JSON.stringify(healthBody(cfg, { mode: 'off' }, {} as any));
    for (const v of ['email-bot@acme.aimaestro.local', '10.9.8.7', 'acme-tenant']) assert.ok(!body.includes(v), v);
  });
});


describe('/health lists the features AI Maestro gates on', () => {
  it('names send-mode (G5) and attachments-amp (G10) beside the earlier ones', () => {
    const body = healthBody(testConfig({}), { mode: 'off' }, {} as any) as { features: string[] };
    for (const f of ['credentials-fd', 'reload', 'test-send', 'send-cap', 'optional-authserv', 'send-mode', 'attachments-amp', 'oauth', 'starttls']) assert.ok(body.features.includes(f), f);
  });
});
