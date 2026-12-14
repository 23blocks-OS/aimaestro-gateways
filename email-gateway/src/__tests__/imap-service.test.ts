import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { ImapService, LOGIN_PAUSE_MS, configPath } from '../imap-service.js';
import { ImapFlowMailbox } from '../imap-client.js';
import { fakeImap, rawMail, TEST_CA } from './fake-imap.js';
import { FakeMailbox, acmeRouting, AR_PASS } from './imap-fakes.js';
import { fakeMaestro, testConfig } from './helpers.js';
import type { GatewayConfig } from '../types.js';
import { parseRouting } from '../mail-config.js';

const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(150_000 - 9, 3)]);
const CREDS = { 'acme-desk': { username: 'desk@acme.example', password: 'pw' } };
const m = (uid: number, o: Parameters<typeof rawMail>[0] = {}) => ({ uid, raw: rawMail({ messageId: `<m${uid}@outside.example>`, ...o }) });

function service(cfg: GatewayConfig, client: FakeMailbox | ((...a: any[]) => any), clock: { now: Date }, extra: Record<string, unknown> = {}) {
  const logs: string[] = [];
  const delivered: string[] = [];
  const svc = new ImapService({
    config: cfg,
    securityConfig: () => ({ operatorEmails: ['boss@acme.example'] }),
    makeClient: typeof client === 'function' ? client : () => client,
    deliver: async (email, target) => { delivered.push(`${target.agentName}<-${email.uid}`); },
    now: () => clock.now,
    log: (l) => logs.push(l),
    ...extra,
  });
  return { svc, logs, delivered };
}

const cfgFor = (routing = acmeRouting(), over: Partial<GatewayConfig> = {}) => testConfig(routing, { mailboxCredentials: CREDS, ...over });

describe('IMAP service: schedules, state and backoff', () => {
  it('polls only when a group is due, on the wall clock', async () => {
    const box = new FakeMailbox({ INBOX: { uidValidity: 7, messages: [] } });
    const clock = { now: new Date('2026-12-14T15:00:10Z') };
    const { svc, delivered } = service(cfgFor(), box, clock);
    await svc.tick(); // first run
    box.folders.INBOX.messages.push(m(1));
    clock.now = new Date('2026-12-14T15:03:00Z');
    await svc.tick();
    assert.strictEqual(box.connects, 1, 'not due inside the same 5-minute slot');
    clock.now = new Date('2026-12-14T15:05:00Z');
    await svc.tick();
    assert.deepStrictEqual(delivered, ['acme-sales<-1']);
    assert.strictEqual(box.closes, 2);
  });

  it('login refused 3 times in a row: paused 60 minutes, persisted across a restart, then tried again', async () => {
    const box = new FakeMailbox({ INBOX: { uidValidity: 7, messages: [] } });
    box.connectError = Object.assign(new Error('auth'), { authenticationFailed: true });
    const cfg = cfgFor();
    const clock = { now: new Date('2026-12-14T15:00:00Z') };
    const { svc, logs } = service(cfg, box, clock);
    for (let i = 0; i < 3; i++) { await svc.tick(); clock.now = new Date(clock.now.getTime() + 5 * 60_000); }
    assert.strictEqual(box.connects, 3);
    assert.match(logs.join('\n'), /ALARM login refused 3 times in a row/);
    assert.ok(svc.health().mailboxes['acme-desk'].loginPausedUntil);
    // A restart does not reset the pause
    const again = service(cfg, box, clock).svc;
    await again.tick();
    assert.strictEqual(box.connects, 3);
    clock.now = new Date(clock.now.getTime() + LOGIN_PAUSE_MS);
    box.connectError = null;
    await again.tick();
    assert.strictEqual(box.connects, 4);
    assert.strictEqual(again.health().mailboxes['acme-desk'].loginPausedUntil, undefined);
  });

  it('an IMAP error that echoes the password is scrubbed in the log and /health', async () => {
    const box = new FakeMailbox({ INBOX: { uidValidity: 7, messages: [] } });
    const secret = 'S3cret-app-pw';
    box.connectError = new Error(`${'x'.repeat(260)} LOGIN desk@acme.example ${secret} failed`); // the password across errLine's cut
    const clock = { now: new Date('2026-12-14T15:00:00Z') };
    const { svc, logs } = service(cfgFor(acmeRouting(), { mailboxCredentials: { 'acme-desk': { username: 'desk@acme.example', password: secret } } }), box, clock);
    await svc.tick();
    assert.ok(!logs.join('\n').includes(secret));
    assert.ok(!JSON.stringify(svc.health()).includes(secret));
    assert.ok(!logs.join('\n').includes(secret.slice(0, 4)), 'not even its start');
    assert.strictEqual(svc.health().mailboxes['acme-desk'].lastError, 'network-error');
  });

  it('network errors back off 1, 2, 5, 10 minutes', async () => {
    const box = new FakeMailbox({ INBOX: { uidValidity: 7, messages: [] } });
    box.connectError = Object.assign(new Error('read ECONNRESET imap.acme.example'), { code: 'ECONNRESET' });
    const clock = { now: new Date('2026-12-14T15:00:00Z') };
    const { svc } = service(cfgFor(), box, clock);
    const at = (min: number) => { clock.now = new Date(Date.parse('2026-12-14T15:00:00Z') + min * 60_000); };
    await svc.tick(); // fails, next try after 1 min
    at(0.5); await svc.tick();
    assert.strictEqual(box.connects, 1);
    at(1); await svc.tick(); // fails, 2 min
    at(2.9); await svc.tick();
    assert.strictEqual(box.connects, 2);
    at(3); await svc.tick(); // fails, 5 min
    at(8); await svc.tick(); // fails, 10 min
    at(17.9); await svc.tick();
    assert.strictEqual(box.connects, 4);
    at(18); await svc.tick();
    assert.strictEqual(box.connects, 5);
    assert.strictEqual(svc.health().mailboxes['acme-desk'].lastError, 'ECONNRESET', 'the code only: no host in /health');
  });

  it('a corrupt state file and .bak: IMAP stopped, /health says why, never a first run', async () => {
    const cfg = cfgFor();
    fs.writeFileSync(path.join(cfg.stateDir, 'imap-state.json'), 'garbage');
    fs.writeFileSync(path.join(cfg.stateDir, 'imap-state.json.bak'), 'garbage');
    const box = new FakeMailbox({ INBOX: { uidValidity: 7, messages: [m(1)] } });
    const { svc, logs } = service(cfg, box, { now: new Date() });
    await svc.tick();
    assert.strictEqual(box.connects, 0);
    assert.strictEqual(svc.health().error, 'state-error');
    assert.match(logs.join('\n'), /\[IMAP\] STOPPED/);
    assert.strictEqual(fs.readFileSync(path.join(cfg.stateDir, 'imap-state.json'), 'utf8'), 'garbage');
  });

  it('live mode with no state stops that mailbox and says why; MAIL_ALLOW_FIRST_RUN=true lets it start', async () => {
    const cfg = cfgFor(acmeRouting(), { allowFirstRun: false });
    const box = new FakeMailbox({ INBOX: { uidValidity: 7, messages: [m(1)] } });
    const clock = { now: new Date('2026-12-14T15:00:00Z') };
    const { svc, logs, delivered } = service(cfg, box, clock);
    await svc.tick();
    assert.match(svc.health().mailboxes['acme-desk'].error!, /no IMAP state for this mailbox while aliases are live/);
    assert.match(logs.join('\n'), /ALARM no IMAP state/);
    clock.now = new Date('2026-12-14T15:30:00Z');
    await svc.tick();
    assert.strictEqual(box.connects, 1, 'stopped until a restart');
    assert.deepStrictEqual(delivered, []);
    const allowed = service({ ...cfg, allowFirstRun: true }, box, clock).svc;
    await allowed.tick();
    assert.strictEqual(allowed.health().mailboxes['acme-desk'].error, undefined);
    assert.strictEqual(box.connects, 2);
  });

  it('live mode with no state but no live alias: the first run is safe and allowed', async () => {
    const cfg = cfgFor(acmeRouting({ live: [] }), { allowFirstRun: false });
    const box = new FakeMailbox({ INBOX: { uidValidity: 7, messages: [m(1)] } });
    const { svc } = service(cfg, box, { now: new Date('2026-12-14T15:00:00Z') });
    await svc.tick();
    assert.strictEqual(svc.health().mailboxes['acme-desk'].error, undefined);
  });

  it('shadow mode may always take a first run', async () => {
    const cfg = cfgFor(acmeRouting(), { allowFirstRun: false, imapMode: 'shadow' });
    const box = new FakeMailbox({ INBOX: { uidValidity: 7, messages: [m(1)] } });
    const { svc } = service(cfg, box, { now: new Date('2026-12-14T15:00:00Z') });
    await svc.tick();
    assert.strictEqual(svc.health().mailboxes['acme-desk'].error, undefined);
  });

  it('the tmp folder is emptied at start', () => {
    const cfg = cfgFor();
    fs.mkdirSync(path.join(cfg.stateDir, 'tmp', 'leftover'), { recursive: true });
    service(cfg, new FakeMailbox({}), { now: new Date() });
    assert.ok(!fs.existsSync(path.join(cfg.stateDir, 'tmp')));
  });

  it('shadow mode writes state only under STATE_DIR/shadow and delivers nothing', async () => {
    const cfg = cfgFor(acmeRouting(), { imapMode: 'shadow' });
    const box = new FakeMailbox({ INBOX: { uidValidity: 7, messages: [] } });
    const clock = { now: new Date('2026-12-14T15:00:00Z') };
    const { svc, delivered } = service(cfg, box, clock);
    await svc.tick();
    box.folders.INBOX.messages.push(m(1));
    clock.now = new Date('2026-12-14T15:05:00Z');
    await svc.tick();
    assert.deepStrictEqual(delivered, []);
    assert.deepStrictEqual(fs.readdirSync(cfg.stateDir).sort(), ['shadow']);
    assert.ok(fs.existsSync(path.join(cfg.stateDir, 'shadow', 'imap-state.json')));
    assert.strictEqual(svc.health().mode, 'shadow');
  });

  it('several mailboxes, each with its own credential and folder; a bad one does not stop the rest', async () => {
    const routing = acmeRouting();
    routing.imap.mailboxes['acme-billing'] = {
      tenant: 'acme', host: 'imap2.example.com', credential: 'acme-billing', authserv_id: 'mx.example.com', folder: 'Billing', default_agent: 'acme-finance',
      groups: { all: { schedule: 'every5', default: true } }, live_aliases: [{ alias: 'default', from_uid: 0 }],
    };
    routing.imap.mailboxes['acme-broken'] = { tenant: 'acme' };
    const cfg = cfgFor(routing, { mailboxCredentials: { ...CREDS, 'acme-billing': { username: 'billing@acme.example', password: 'pw2' } } });
    const boxes: Record<string, FakeMailbox> = {
      'imap.example.com': new FakeMailbox({ INBOX: { uidValidity: 7, messages: [] } }),
      'imap2.example.com': new FakeMailbox({ Billing: { uidValidity: 3, messages: [] } }),
    };
    const used: string[] = [];
    const clock = { now: new Date('2026-12-14T15:00:00Z') };
    const { svc, delivered } = service(cfg, (mb: any, cred: any) => { used.push(`${mb.name}:${cred.username}`); return boxes[mb.host]; }, clock);
    await svc.tick();
    boxes['imap.example.com'].folders.INBOX.messages.push(m(1));
    boxes['imap2.example.com'].folders.Billing.messages.push(m(1, { to: 'invoices@vendor.example' }));
    clock.now = new Date('2026-12-14T15:05:00Z');
    await svc.tick();
    assert.deepStrictEqual(delivered.sort(), ['acme-finance<-1', 'acme-sales<-1']);
    assert.deepStrictEqual([...new Set(used)].sort(), ['acme-billing:billing@acme.example', 'acme-desk:desk@acme.example']);
    assert.strictEqual(svc.health().mailboxes['acme-broken'].error, 'config-error at imap.mailboxes.acme-broken.host');
    // never an alias or a value in /health (it has no token)
    assert.strictEqual(configPath('imap.mailboxes.acme-desk: alias support@acme.example is in two groups'), 'imap.mailboxes.acme-desk');
  });
});

describe('IMAP service with the real client against a fake IMAP server (TLS, loopback)', () => {
  const servers: Array<{ close: () => Promise<void> }> = [];
  after(async () => { for (const s of servers) await s.close(); });

  it('read-only end to end: EXAMINE and BODY.PEEK only, nothing stored; delivered through the shared path to a fake AI Maestro', async () => {
    const srv = await fakeImap({ folders: { INBOX: { uidValidity: 7, messages: [] }, Spam: { uidValidity: 9, specialUse: '\\Junk', messages: [] } } });
    servers.push(srv);
    const maestro = await fakeMaestro();
    servers.push(maestro);
    const routing = acmeRouting({ spamMode: 'count' });
    routing.imap.mailboxes['acme-desk'].host = 'localhost';
    routing.imap.mailboxes['acme-desk'].port = srv.port;
    const cfg = testConfig(routing, { mailboxCredentials: CREDS });
    cfg.amp.maestroUrl = maestro.url;
    const clock = { now: new Date('2026-12-14T15:00:00Z') };
    const svc = new ImapService({
      config: cfg, securityConfig: () => ({ operatorEmails: ['boss@acme.example'] }),
      makeClient: (mb, c) => new ImapFlowMailbox({ host: mb.host, port: mb.port, username: c.username, password: c.password }, { ca: TEST_CA }),
      now: () => clock.now, log: () => {},
    });
    await svc.tick();
    srv.commands.length = 0;
    clock.now = new Date('2026-12-14T15:05:00Z');
    // New mail: an operator mail with an attachment to sales@, and a spam-folder mail
    srv.folders.INBOX.messages.push(m(1, { from: 'boss@acme.example', ar: [AR_PASS], attachment: { name: 'po.pdf', content: PDF } }));
    srv.folders.Spam.messages.push(m(1, { to: 'sales@acme.example', from: 'x@spam.example' }));
    await svc.tick();

    assert.deepStrictEqual(srv.violations, []);
    assert.ok(srv.commands.some((c) => c.startsWith('EXAMINE')));
    assert.ok(!srv.commands.some((c) => /^(SELECT|STORE|UID STORE|COPY|MOVE|EXPUNGE)/.test(c)));
    // The body came in partial chunks (streamed), never one whole FETCH
    assert.ok(srv.commands.filter((c) => /BODY\.PEEK\[\]<\d+\.65536>/.test(c)).length >= 3, srv.commands.join('\n'));
    assert.ok(srv.commands.some((c) => /BODY\.PEEK\[HEADER\]<0\.262145>/.test(c)), 'header fetched with its cap');

    assert.strictEqual(maestro.routes.length, 1);
    const ctx = maestro.routes[0].body.payload.context;
    assert.strictEqual(maestro.routes[0].body.to, 'acme-sales@acme.aimaestro.local');
    assert.deepStrictEqual([ctx.channel.transport, ctx.email.mailbox, ctx.email.folder, ctx.email.uid, ctx.email.alias], ['imap', 'acme-desk', 'INBOX', 1, 'sales@acme.example']);
    assert.strictEqual(ctx.security.trust, 'operator');
    assert.strictEqual(ctx.email.attachments[0].size, 150_000);
    assert.match(ctx.email.attachments[0].path, /acme-sales\/inbox\//);
    assert.ok(fs.readFileSync(ctx.email.attachments[0].path).equals(PDF));
    // Staging cleaned up
    assert.deepStrictEqual(fs.readdirSync(path.join(cfg.stateDir, 'tmp')), []);
  });

  /** A live service on the real client against the fake server, with one mail of three chunks waiting */
  async function midFetch(drop: 'dropMidFetch' | 'stallMidFetch') {
    const srv = await fakeImap({ folders: { INBOX: { uidValidity: 7, messages: [] } } });
    servers.push(srv);
    const routing = acmeRouting({ limits: { max_send_retries: 2, max_body_timeouts: 5 } });
    routing.imap.mailboxes['acme-desk'].host = 'localhost';
    routing.imap.mailboxes['acme-desk'].port = srv.port;
    const cfg = testConfig(routing, { mailboxCredentials: CREDS });
    const clock = { now: new Date('2026-12-14T15:00:00Z') };
    const delivered: number[] = [];
    const logs: string[] = [];
    const svc = new ImapService({
      config: cfg, securityConfig: () => ({ operatorEmails: [] }),
      makeClient: (mb, c) => new ImapFlowMailbox({ host: mb.host, port: mb.port, username: c.username, password: c.password }, { ca: TEST_CA, logoutTimeoutMs: 300 }),
      deliver: async (email) => { delivered.push(email.uid!); },
      now: () => clock.now, log: (l) => logs.push(l), bodyTimeoutMs: 1500,
    });
    await svc.tick();
    srv.folders.INBOX.messages.push(m(1, { attachment: { name: 'a.pdf', content: PDF } }));
    srv.options[drop] = true;
    const state = () => JSON.parse(fs.readFileSync(path.join(cfg.stateDir, 'imap-state.json'), 'utf8')).mailboxes['acme-desk'];
    return { srv, svc, clock, delivered, logs, state };
  }

  for (const kind of ['dropMidFetch', 'stallMidFetch'] as const) {
    it(`${kind === 'dropMidFetch' ? 'a connection dropped' : 'a server that stalls'} mid-fetch is a connection failure: never a retry against the mail, never a dead letter`, async () => {
      const t = await midFetch(kind);
      // More failed polls than max_send_retries (2): each one backs off, none counts against the mail
      for (let i = 0; i < 3; i++) {
        t.clock.now = new Date(t.clock.now.getTime() + 15 * 60_000);
        await t.svc.tick();
        assert.deepStrictEqual(t.delivered, []);
        const st = t.state();
        assert.deepStrictEqual(st.cursors['INBOX#sales'].retries, {});
        assert.strictEqual(st.cursors['INBOX#sales'].lastUid, 0);
        assert.deepStrictEqual(st.deadLetters, []);
        assert.match(t.svc.health().mailboxes['acme-desk'].lastError!, kind === 'dropMidFetch' ? /^NoConnection$|^network-error$/ : /^BodyTimeout$/);
        assert.ok(t.logs.some((l) => (kind === 'dropMidFetch' ? /Connection not available|NoConnection/ : /not read within 2 s/).test(l)), 'the full line is in the log');
      }
      assert.ok(!t.logs.some((l) => /could not be read or routed|DEAD-LETTER/.test(l)), t.logs.join('\n'));
      // The server is well again: the mail is delivered once
      t.srv.options[kind] = false;
      t.clock.now = new Date(t.clock.now.getTime() + 15 * 60_000);
      await t.svc.tick();
      assert.deepStrictEqual(t.delivered, [1]);
      assert.strictEqual(t.state().cursors['INBOX#sales'].lastUid, 1);
    });
  }

  it('the real client caps the header block: an oversized one is dead-lettered by UID, nothing delivered', async () => {
    const srv = await fakeImap({ folders: { INBOX: { uidValidity: 7, messages: [] } } });
    servers.push(srv);
    const routing = acmeRouting({ limits: { max_header_bytes: 600 } });
    routing.imap.mailboxes['acme-desk'].host = 'localhost';
    routing.imap.mailboxes['acme-desk'].port = srv.port;
    const cfg = testConfig(routing, { mailboxCredentials: CREDS });
    const clock = { now: new Date('2026-12-14T15:00:00Z') };
    const delivered: number[] = [];
    const svc = new ImapService({
      config: cfg, securityConfig: () => ({ operatorEmails: [] }),
      makeClient: (mb, c) => new ImapFlowMailbox({ host: mb.host, port: mb.port, username: c.username, password: c.password }, { ca: TEST_CA }),
      deliver: async (email) => { delivered.push(email.uid!); },
      now: () => clock.now, log: () => {},
    });
    await svc.tick();
    srv.folders.INBOX.messages.push(m(1, { extra: [`X-Big: ${'y'.repeat(2000)}`] }), m(2));
    clock.now = new Date('2026-12-14T15:05:00Z');
    await svc.tick();
    assert.deepStrictEqual(delivered, [2]);
    const st = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, 'imap-state.json'), 'utf8')).mailboxes['acme-desk'];
    assert.match(st.deadLetters[0].reason, /header block over 600 bytes/);
  });

  it('the server certificate is checked: an unknown CA refuses to connect', async () => {
    const srv = await fakeImap({ folders: { INBOX: { uidValidity: 7, messages: [] } } });
    servers.push(srv);
    const c = new ImapFlowMailbox({ host: 'localhost', port: srv.port, username: 'desk@acme.example', password: 'pw' });
    await assert.rejects(c.connect(), /certificate|self.signed/i);
    assert.strictEqual(srv.logins, 0);
    const ok = new ImapFlowMailbox({ host: 'localhost', port: srv.port, username: 'desk@acme.example', password: 'pw' }, { ca: TEST_CA });
    await ok.connect();
    await ok.close();
    assert.strictEqual(srv.logins, 1);
  });

  it('a refused login is recognised as an authentication failure', async () => {
    const srv = await fakeImap({ folders: { INBOX: { uidValidity: 7, messages: [] } } });
    servers.push(srv);
    const c = new ImapFlowMailbox({ host: 'localhost', port: srv.port, username: 'desk@acme.example', password: 'wrong' }, { ca: TEST_CA });
    const err = await c.connect().then(() => null, (e) => e);
    const { isAuthFailure } = await import('../imap-client.js');
    assert.strictEqual(isAuthFailure(err), true);
    await c.close();
  });
});

describe('routing file written by older versions', () => {
  it('routes and defaults with a host key (the management UI wrote it) still load', () => {
    const r = parseRouting({
      routes: { 'agent@acme.example': { agent: 'acme-agent', host: 'acme-host' } },
      defaults: { default: { agent: 'default-agent', host: 'localhost' } },
    });
    assert.strictEqual(r.routes['agent@acme.example'].agent, 'acme-agent');
    assert.strictEqual(r.defaults.default.agent, 'default-agent');
    assert.strictEqual(r.imap, null);
  });
  it('the routing.yaml shipped in this repo loads', async () => {
    const { parse } = await import('yaml');
    const file = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'routing.yaml');
    assert.doesNotThrow(() => parseRouting(parse(fs.readFileSync(file, 'utf8'))));
  });
});
