/**
 * G1 (XOAUTH2 with the refresh in the gateway) and G9 (SMTP STARTTLS). No real network: a fake token endpoint (the
 * fetch seam), the fake IMAP server, and smtp-server on loopback.
 */
import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import nodemailer from 'nodemailer';
import { SMTPServer, type SMTPServerAuthentication, type SMTPServerAuthenticationResponse } from 'smtp-server';
import { TokenSource, parseOAuth, setOAuthFetchForTests, updatesFd, writeTokenUpdate, MICROSOFT_SCOPES, OAuthRevoked, type OAuthSettings } from '../oauth.js';
import { parseMailboxCredentials, parseRouting } from '../mail-config.js';
import { ImapFlowMailbox } from '../imap-client.js';
import { sendViaSmtp, setTransportFactoryForTests, transportOptions, buildMail } from '../smtp.js';
import { ImapService } from '../imap-service.js';
import { mailHealth } from '../health.js';
import { mailStats } from '../mail-stats.js';
import { checkMailbox, parseToolArgs, testSend } from '../mailbox-tools.js';
import { fakeImap, TEST_CA } from './fake-imap.js';
import { acmeRouting } from './imap-fakes.js';
import { testConfig } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const KEY = fs.readFileSync(path.join(here, 'fixtures', 'test-imap-key.pem'));
const REFRESH = 'CANARY-REFRESH-1';
const SECRET = 'CANARY-CLIENT-SECRET';

interface TokenCall { url: string; body: URLSearchParams }

/** A fake token endpoint: answers in order (the last answer repeats) and records each request */
function tokenEndpoint(answers: Array<{ status?: number; json: Record<string, unknown> } | 'down'>) {
  const calls: TokenCall[] = [];
  setOAuthFetchForTests(async (url, init) => {
    calls.push({ url, body: new URLSearchParams(String(init.body)) });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (a === 'down') throw new TypeError('fetch failed');
    return new Response(JSON.stringify(a.json), { status: a.status ?? 200, headers: { 'content-type': 'application/json' } });
  });
  return calls;
}
const google: OAuthSettings = { provider: 'google', clientId: 'cid.apps.example', clientSecret: SECRET, refreshToken: REFRESH };

afterEach(() => setOAuthFetchForTests(null));

describe('token refresh (G1)', () => {
  it('Google: asks once, keeps the token until 5 minutes before it expires, then renews', async () => {
    const calls = tokenEndpoint([{ json: { access_token: 'at-1', expires_in: 3600 } }, { json: { access_token: 'at-2', expires_in: 3600 } }]);
    let now = 1_000_000;
    const t = new TokenSource('acme-desk', { ...google }, { now: () => now });
    assert.strictEqual(await t.accessToken(), 'at-1');
    now += 54 * 60_000;
    assert.strictEqual(await t.accessToken(), 'at-1');
    now += 2 * 60_000;
    assert.strictEqual(await t.accessToken(), 'at-2');
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[0].url, 'https://oauth2.googleapis.com/token');
    assert.deepStrictEqual(Object.fromEntries(calls[0].body), { grant_type: 'refresh_token', refresh_token: REFRESH, client_id: 'cid.apps.example', client_secret: SECRET });
  });

  it('Microsoft public client: tenant in the URL, the IMAP and SMTP scopes, no client secret', async () => {
    const calls = tokenEndpoint([{ json: { access_token: 'at-1', expires_in: 3599 } }]);
    await new TokenSource('m', { provider: 'microsoft', clientId: 'cid', refreshToken: REFRESH, tenant: 'organizations' }).accessToken();
    await new TokenSource('m', { provider: 'microsoft', clientId: 'cid', refreshToken: REFRESH }).accessToken();
    assert.strictEqual(calls[0].url, 'https://login.microsoftonline.com/organizations/oauth2/v2.0/token');
    assert.strictEqual(calls[1].url, 'https://login.microsoftonline.com/common/oauth2/v2.0/token');
    assert.strictEqual(calls[0].body.get('scope'), MICROSOFT_SCOPES);
    assert.strictEqual(calls[0].body.get('client_secret'), null);
  });

  it('callers during a refresh share it: one request, so a rotating refresh token is never sent twice', async () => {
    const calls = tokenEndpoint([{ json: { access_token: 'at-1', expires_in: 3600, refresh_token: 'rt-2' } }, { json: { access_token: 'at-2', expires_in: 3600 } }]);
    const rotated: string[] = [];
    let now = 1_000_000;
    const t = new TokenSource('acme-desk', { ...google }, { now: () => now, onRotate: (_c, r) => rotated.push(r) });
    const got = await Promise.all([t.accessToken(), t.accessToken(true), t.accessToken()]);
    assert.deepStrictEqual(got, ['at-1', 'at-1', 'at-1']);
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(rotated, ['rt-2']);
    // The next refresh sends the rotated token
    now += 31_000;
    assert.strictEqual(await t.accessToken(true), 'at-2');
    assert.strictEqual(calls[1].body.get('refresh_token'), 'rt-2');
    assert.ok(t.secrets().includes('rt-2') && t.secrets().includes('at-2'));
  });

  it('a rotated refresh token is written as one JSON line to TOKEN_UPDATES_FD, never to stdout, stderr or a closed descriptor', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-oauth-'));
    const file = path.join(dir, 'updates');
    const fd = fs.openSync(file, 'w');
    const closed = fs.openSync(path.join(dir, 'other'), 'w');
    fs.closeSync(closed);
    const logs: string[] = [];
    const log = (l: string) => logs.push(l);
    try {
      assert.strictEqual(updatesFd(String(fd), log), fd);
      const dirFd = fs.openSync(dir, 'r');
      try {
        for (const bad of ['1', '2', 'x', String(closed), String(dirFd)]) assert.strictEqual(updatesFd(bad, log), null, bad);
      } finally {
        fs.closeSync(dirFd);
      }
      assert.strictEqual(updatesFd(undefined, log), null);
      writeTokenUpdate('acme-desk', 'rt-new', fd, log);
      writeTokenUpdate('acme-desk', 'rt-newer', fd, log);
      writeTokenUpdate('acme-desk', 'rt-leak', null, log);
      assert.strictEqual(process.env.TOKEN_UPDATES_FD, undefined, 'taken out of the environment');
    } finally {
      fs.closeSync(fd);
    }
    assert.deepStrictEqual(fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), [
      { credential: 'acme-desk', refresh_token: 'rt-new' }, { credential: 'acme-desk', refresh_token: 'rt-newer' },
    ]);
    assert.strictEqual(logs.length, 5);
    assert.ok(!logs.join('\n').includes('rt-'), 'no token in a log line');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a forced refresh right after another is skipped: a server that refuses every token costs no refresh per send', async () => {
    const calls = tokenEndpoint([{ json: { access_token: 'at-1', expires_in: 3600 } }, { json: { access_token: 'at-2', expires_in: 3600 } }, { json: { access_token: 'at-3', expires_in: 3600 } }]);
    let now = 1_000_000;
    const t = new TokenSource('acme-desk', { ...google }, { now: () => now });
    await t.accessToken();
    assert.strictEqual(await t.accessToken(true), 'at-2');
    now += 10_000;
    assert.strictEqual(await t.accessToken(true), 'at-2');
    now += 30_000;
    assert.strictEqual(await t.accessToken(true), 'at-3');
    assert.strictEqual(calls.length, 3);
  });

  it('invalid_grant: revoked, every later call fails at once with no request; other errors give the code only', async () => {
    const calls = tokenEndpoint([{ status: 400, json: { error: 'invalid_grant', error_description: `bad ${REFRESH}` } }]);
    const t = new TokenSource('acme-desk', { ...google });
    await assert.rejects(t.accessToken(), (e: Error) => e instanceof OAuthRevoked && !e.message.includes(REFRESH));
    await assert.rejects(t.accessToken(true), OAuthRevoked);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(t.revoked, true);

    tokenEndpoint([{ status: 401, json: { error: 'invalid_client', error_description: `echo ${SECRET}` } }]);
    await assert.rejects(new TokenSource('x', { ...google }).accessToken(), (e: Error & { code?: string }) => e.message.endsWith('invalid_client') && e.code === 'oauth-error');
    tokenEndpoint(['down']);
    const down = new TokenSource('x', { ...google });
    await assert.rejects(down.accessToken(), (e: Error & { code?: string }) => e.code === 'oauth-network');
    assert.strictEqual(down.revoked, false);
  });
});

describe('credentials entries (G1 contract)', () => {
  it('takes {username, app_password} or {username, oauth}; anything else is left out', () => {
    const oauth = { provider: 'microsoft', client_id: 'cid', refresh_token: 'rt', tenant: '0f1e2d3c-aaaa-bbbb-cccc-1234567890ab' };
    const c = parseMailboxCredentials({
      pw: { username: 'a@acme.example', app_password: 'p' },
      ms: { username: 'b@acme.example', oauth },
      both: { username: 'c@acme.example', app_password: 'p', oauth },
      badProvider: { username: 'd@acme.example', oauth: { ...oauth, provider: 'yahoo' } },
      tenantPath: { username: 'e@acme.example', oauth: { ...oauth, tenant: '../evil.example/x' } },
      googleTenant: { username: 'f@acme.example', oauth: { provider: 'google', client_id: 'c', refresh_token: 'r', tenant: 'common' } },
      noRefresh: { username: 'g@acme.example', oauth: { provider: 'google', client_id: 'c' } },
    });
    assert.deepStrictEqual(Object.keys(c).sort(), ['ms', 'pw']);
    assert.strictEqual(c.ms.password, '');
    assert.strictEqual(c.ms.token?.provider, 'microsoft');
    assert.strictEqual(c.pw.token, undefined);
    assert.deepStrictEqual(parseOAuth({ provider: 'google', client_id: 'c', client_secret: null, refresh_token: 'r' }), { provider: 'google', clientId: 'c', refreshToken: 'r' });
  });
});

describe('IMAP XOAUTH2 (G1)', () => {
  it('signs in with the access token; a refused token is renewed once, then the poll goes on', async () => {
    const srv = await fakeImap({ accessTokens: ['at-2'], folders: { INBOX: { uidValidity: 1, messages: [] } } });
    const calls = tokenEndpoint([{ json: { access_token: 'at-1', expires_in: 3600 } }, { json: { access_token: 'at-2', expires_in: 3600 } }]);
    const c = new ImapFlowMailbox({ host: 'localhost', port: srv.port, username: 'desk@acme.example', password: '', token: new TokenSource('acme-desk', { ...google }) }, { ca: TEST_CA });
    try {
      await c.connect();
      assert.strictEqual((await c.openFolder('INBOX')).uidValidity, 1);
      assert.deepStrictEqual(srv.tokensSeen, ['at-1', 'at-2']);
      assert.strictEqual(calls.length, 2);
      assert.ok(!srv.commands.some((x) => x.startsWith('LOGIN')), 'no password login');
    } finally {
      await c.close();
      await srv.close();
    }
  });

  it('a token refused twice is a login failure (the login backoff counts it), not a loop', async () => {
    const srv = await fakeImap({ accessTokens: ['never'], folders: { INBOX: { uidValidity: 1, messages: [] } } });
    const calls = tokenEndpoint([{ json: { access_token: 'at-x', expires_in: 3600 } }]);
    const c = new ImapFlowMailbox({ host: 'localhost', port: srv.port, username: 'desk@acme.example', password: '', token: new TokenSource('acme-desk', { ...google }) }, { ca: TEST_CA });
    try {
      await assert.rejects(c.connect(), (e: { authenticationFailed?: boolean }) => e.authenticationFailed === true);
      assert.strictEqual(calls.length, 2);
      assert.strictEqual(srv.tokensSeen.length, 2);
    } finally {
      await c.close();
      await srv.close();
    }
  });

  it('check-mailbox takes the OAuth credential; a revoked one answers oauth-revoked without the secrets', async () => {
    const srv = await fakeImap({ accessTokens: ['at-1'], folders: { INBOX: { uidValidity: 1, messages: [] } } });
    try {
      tokenEndpoint([{ json: { access_token: 'at-1', expires_in: 3600 } }]);
      const input = (token: TokenSource) => ({ account: { host: 'localhost', port: srv.port, username: 'desk@acme.example', password: '', token }, folder: 'INBOX', domain: 'acme.example', headers: 10 });
      assert.strictEqual((await checkMailbox(input(new TokenSource('stdin', { ...google })), { ca: TEST_CA })).ok, true);
      tokenEndpoint([{ status: 400, json: { error: 'invalid_grant' } }]);
      const r = await checkMailbox(input(new TokenSource('stdin', { ...google })), { ca: TEST_CA });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.error, 'oauth-revoked');
      assert.ok(!JSON.stringify(r).includes(REFRESH) && !JSON.stringify(r).includes(SECRET));
    } finally {
      await srv.close();
    }
  });
});

describe('IMAP service: a revoked sign-in stops the mailbox (G1)', () => {
  it('oauth-revoked in /health and /api/stats; no more polls or token requests until a restart', async () => {
    const calls = tokenEndpoint([{ status: 400, json: { error: 'invalid_grant' } }]);
    const token = new TokenSource('acme-desk', { ...google });
    const cfg = testConfig(acmeRouting(), { mailboxCredentials: { 'acme-desk': { username: 'desk@acme.example', password: '', token } } });
    let connects = 0;
    const logs: string[] = [];
    const svc = new ImapService({
      config: cfg, securityConfig: () => ({ operatorEmails: [] }), log: (l) => logs.push(l),
      makeClient: (_mb, cred) => ({ connect: async () => { connects++; await cred.token!.accessToken(); }, close: async () => {} } as any),
      now: () => new Date('2026-12-14T15:00:00Z'),
    });
    await svc.tick();
    await svc.tick();
    assert.strictEqual(connects, 1);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(logs.filter((l) => l.includes('oauth-revoked')).length, 1);
    assert.strictEqual(svc.health().mailboxes['acme-desk'].error, 'oauth-revoked');
    const now = Date.parse('2026-12-14T15:00:00Z');
    const h = mailHealth({ now, config: cfg, smtpMode: 'off', imap: svc.status(), outbound: { lastReadOkAt: null, retryBacklog: 0, oldestRetryAt: null }, heartbeat: null, startedAt: now });
    assert.deepStrictEqual((h.mailboxes['acme-desk'] as { errors: unknown }).errors, [{ path: 'login', code: 'oauth-revoked' }]);
    assert.ok(h.reasons.includes('mailbox-stopped:acme-desk'));
    assert.strictEqual(mailStats(cfg, svc.status(), now)['acme-desk'].error, 'oauth-revoked');
    assert.ok(!logs.join('\n').includes(REFRESH));
  });
});

describe('IMAP service: a sign-in revoked by a send', () => {
  it('a sign-in revoked by a send stops the mailbox before it connects', async () => {
    tokenEndpoint([{ status: 400, json: { error: 'invalid_grant' } }]);
    const token = new TokenSource('acme-desk', { ...google });
    await token.accessToken().catch(() => {});
    const cfg = testConfig(acmeRouting(), { mailboxCredentials: { 'acme-desk': { username: 'desk@acme.example', password: '', token } } });
    let connects = 0;
    const svc = new ImapService({
      config: cfg, securityConfig: () => ({ operatorEmails: [] }), log: () => {},
      makeClient: () => ({ connect: async () => { connects++; }, close: async () => {} } as any),
      now: () => new Date('2026-12-14T15:00:00Z'),
    });
    await svc.tick();
    assert.strictEqual(connects, 0);
    assert.strictEqual(svc.health().mailboxes['acme-desk'].error, 'oauth-revoked');
  });
});

describe('SMTP: XOAUTH2 (G1) and STARTTLS (G9)', () => {
  let smtp: SMTPServer;
  let plain: SMTPServer;
  let port: number;
  let plainPort: number;
  let accepted: string[] = [];
  let tokens: string[] = [];
  let received = 0;
  let refusal: 'challenge' | '535' = '535';
  before(async () => {
    const opts = (o: Record<string, unknown>) => ({
      key: KEY, cert: TEST_CA, logger: false, authMethods: ['XOAUTH2', 'PLAIN'],
      onAuth(auth: SMTPServerAuthentication, _s: unknown, cb: (e: Error | null, r?: SMTPServerAuthenticationResponse) => void) {
        tokens.push(auth.accessToken ?? `pw:${auth.password}`);
        if (auth.accessToken && accepted.includes(auth.accessToken)) return cb(null, { user: auth.username! });
        // Gmail answers a refused token with a 334 challenge, Microsoft with a plain 535
        if (refusal === 'challenge') return cb(null, { data: { status: '401', schemes: 'bearer' } } as SMTPServerAuthenticationResponse);
        cb(Object.assign(new Error('5.7.3 Authentication unsuccessful'), { responseCode: 535 }));
      },
      onData(stream: NodeJS.ReadableStream, _s: unknown, cb: () => void) { stream.resume(); stream.on('end', () => { received++; cb(); }); },
      ...o,
    });
    // 587: plain connection, STARTTLS offered; a second server that never offers it
    smtp = new SMTPServer(opts({ secure: false }));
    plain = new SMTPServer(opts({ secure: false, disabledCommands: ['STARTTLS'] }));
    for (const s of [smtp, plain]) s.on('error', () => {});
    await new Promise<void>((r) => smtp.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>((r) => plain.listen(0, '127.0.0.1', () => r()));
    port = (smtp.server.address() as { port: number }).port;
    plainPort = (plain.server.address() as { port: number }).port;
    setTransportFactoryForTests((o) => nodemailer.createTransport({ ...o, tls: { ...o.tls, ca: TEST_CA, servername: 'localhost' } }));
  });
  after(async () => {
    setTransportFactoryForTests(null);
    await new Promise<void>((r) => smtp.close(() => r()));
    await new Promise<void>((r) => plain.close(() => r()));
  });
  const mail = () => buildMail({ alias: 'sales@acme.example', to: 'desk@acme.example', subject: 's', body: 'b' }, '<t1@acme.example>');

  it('options: 465 implicit TLS, 587 STARTTLS required, the certificate always checked, never plain text', () => {
    const tls = transportOptions({ host: 'h', port: 465 }, { user: 'u', pass: 'p' });
    assert.strictEqual(tls.secure, true);
    const st = transportOptions({ host: 'h', port: 587 }, { user: 'u', pass: 'p' });
    assert.deepStrictEqual([st.secure, st.requireTLS, st.ignoreTLS, (st.tls as { rejectUnauthorized: boolean }).rejectUnauthorized], [false, true, false, true]);
    assert.strictEqual(transportOptions({ host: 'h', port: 465, security: 'starttls' }, { user: 'u', pass: 'p' }).requireTLS, true);
  });

  for (const kind of ['535', 'challenge'] as const) {
    it(`sends over STARTTLS with an access token; a token refused (${kind}) is renewed once, never twice`, async () => {
      refusal = kind;
      accepted = ['at-2']; tokens = []; received = 0;
      let calls = tokenEndpoint([{ json: { access_token: 'at-1', expires_in: 3600 } }, { json: { access_token: 'at-2', expires_in: 3600 } }]);
      await sendViaSmtp({ host: '127.0.0.1', port, security: 'starttls' }, { user: 'desk@acme.example', pass: '', token: new TokenSource('acme-desk', { ...google }) }, mail());
      assert.deepStrictEqual(tokens, ['at-1', 'at-2']);
      assert.strictEqual(calls.length, 2);
      assert.strictEqual(received, 1);
      // Refused again after the renewal: a login failure, not a loop
      accepted = []; tokens = [];
      calls = tokenEndpoint([{ json: { access_token: 'at-3', expires_in: 3600 } }]);
      await assert.rejects(sendViaSmtp({ host: '127.0.0.1', port, security: 'starttls' }, { user: 'desk@acme.example', pass: '', token: new TokenSource('y', { ...google }) }, mail()),
        (e: Error & { transient?: boolean }) => e.transient === false);
      assert.strictEqual(calls.length, 2);
      assert.strictEqual(tokens.length, 2);
      refusal = '535';
    });
  }

  it('a server that does not offer STARTTLS is refused before any login: no plain-text fallback', async () => {
    accepted = ['at-1']; tokens = []; received = 0;
    tokenEndpoint([{ json: { access_token: 'at-1', expires_in: 3600 } }]);
    await assert.rejects(sendViaSmtp({ host: '127.0.0.1', port: plainPort, security: 'starttls' }, { user: 'desk@acme.example', pass: '', token: new TokenSource('x', { ...google }) }, mail()));
    assert.deepStrictEqual(tokens, []);
    assert.strictEqual(received, 0);
  });

  it('a revoked sign-in fails the send at once, not as a retry, without the secrets', async () => {
    accepted = []; tokens = [];
    tokenEndpoint([{ status: 400, json: { error: 'invalid_grant' } }]);
    await assert.rejects(
      sendViaSmtp({ host: '127.0.0.1', port, security: 'starttls' }, { user: 'desk@acme.example', pass: '', token: new TokenSource('x', { ...google }) }, mail()),
      (e: Error & { transient?: boolean }) => e.message.startsWith('oauth-revoked') && e.transient === false && !e.message.includes(REFRESH),
    );
    assert.deepStrictEqual(tokens, []);
  });

  it('the token endpoint out of reach is a retry; a refused client is not', async () => {
    tokenEndpoint(['down']);
    await assert.rejects(
      sendViaSmtp({ host: '127.0.0.1', port, security: 'starttls' }, { user: 'desk@acme.example', pass: '', token: new TokenSource('x', { ...google }) }, mail()),
      (e: Error & { transient?: boolean }) => e.transient === true && e.message.startsWith('oauth-network:'),
    );
    tokenEndpoint([{ status: 401, json: { error: 'invalid_client' } }]);
    await assert.rejects(
      sendViaSmtp({ host: '127.0.0.1', port, security: 'starttls' }, { user: 'desk@acme.example', pass: '', token: new TokenSource('x', { ...google }) }, mail()),
      (e: Error & { transient?: boolean }) => e.transient === false && e.message.startsWith('oauth-error:'),
    );
  });

  it('test-send over STARTTLS with the OAuth credential (one-shot)', async () => {
    accepted = ['at-1']; tokens = []; received = 0;
    tokenEndpoint([{ json: { access_token: 'at-1', expires_in: 3600 } }]);
    const srv = await fakeImap({ accessTokens: ['at-1'], folders: { INBOX: { uidValidity: 1, messages: [] } } });
    try {
      const token = new TokenSource('stdin', { ...google });
      const r = await testSend({
        account: { host: 'localhost', port: srv.port, username: 'desk@acme.example', password: '', token }, smtp: { host: '127.0.0.1', port, security: 'starttls' },
        alias: 'sales@acme.example', to: 'desk@acme.example', fromName: null, signature: null, folder: 'INBOX', waitMs: 100,
      }, { ca: TEST_CA }, 50, 0);
      assert.strictEqual(r.ok, true);
      assert.strictEqual(received, 1);
      assert.deepStrictEqual(tokens, ['at-1']);
    } finally {
      await srv.close();
    }
  });
});

describe('configuration and one-shot flags (G1, G9)', () => {
  it('smtp.security: tls or starttls, by port when left out (587 starttls, else tls); anything else refuses the mailbox', () => {
    const smtpOf = (smtp: unknown) => {
      const r = acmeRouting();
      r.imap.mailboxes['acme-desk'].smtp = smtp;
      return parseRouting(r).imap!;
    };
    assert.deepStrictEqual(smtpOf({ host: 'smtp.example.com', port: 587 }).mailboxes[0].smtp, { host: 'smtp.example.com', port: 587, security: 'starttls' });
    assert.deepStrictEqual(smtpOf({ host: 'smtp.example.com' }).mailboxes[0].smtp, { host: 'smtp.example.com', port: 465, security: 'tls' });
    assert.deepStrictEqual(smtpOf({ host: 'smtp.example.com', port: 2525 }).mailboxes[0].smtp, { host: 'smtp.example.com', port: 2525, security: 'tls' });
    assert.match(smtpOf({ host: 'smtp.example.com', port: 25, security: 'none' }).mailboxErrors['acme-desk'], /security must be tls or starttls/);
  });

  const send = ['--test-send', 'sales@acme.example', '--host', 'imap.example.com', '--smtp-host', 'smtp.example.com'];
  it('--credential-stdin reads one JSON entry; --user may be left out; --smtp-security picks the mode', () => {
    const entry = JSON.stringify({ username: 'desk@acme.example', oauth: { provider: 'google', client_id: 'c', client_secret: 's', refresh_token: 'r' } });
    const r = parseToolArgs([...send, '--credential-stdin', '--smtp-port', '587'], entry);
    assert.strictEqual(r.kind, 'send');
    assert.strictEqual(r.input.account.username, 'desk@acme.example');
    assert.strictEqual(r.input.account.token?.credential, 'stdin');
    assert.deepStrictEqual(r.input.smtp, { host: 'smtp.example.com', port: 587, security: 'starttls' });
    const st = parseToolArgs([...send, '--user', 'desk@acme.example', '--smtp-security', 'starttls'], 'pw');
    assert.strictEqual(st.kind === 'send' && st.input.smtp.security, 'starttls');
    const pw = parseToolArgs(['--check-mailbox', '--host', 'imap.example.com', '--credential-stdin'], JSON.stringify({ username: 'desk@acme.example', app_password: 'pw' }));
    assert.deepStrictEqual(pw.input.account, { host: 'imap.example.com', port: 993, username: 'desk@acme.example', password: 'pw' });
  });

  it('refuses a bad entry, a plain-text mode and a different user, without quoting stdin', () => {
    for (const [argv, stdin, why] of [
      [[...send, '--credential-stdin'], `{"username": "desk@acme.example", "app_password": "${SECRET}"`, /stdin is not JSON/],
      [[...send, '--credential-stdin'], JSON.stringify({ username: 'desk@acme.example', oauth: { provider: 'google', refresh_token: SECRET } }), /stdin must be/],
      [[...send, '--credential-stdin', '--user', 'other@acme.example'], JSON.stringify({ username: 'desk@acme.example', app_password: SECRET }), /differ/],
      [[...send, '--credential-stdin', '--credential-stdin'], JSON.stringify({ username: 'desk@acme.example', app_password: SECRET }), /given twice/],
      [[...send, '--user', 'desk@acme.example', '--smtp-security', 'none'], 'pw', /tls or starttls/],
    ] as Array<[string[], string, RegExp]>) {
      assert.throws(() => parseToolArgs(argv, stdin), (e: Error) => why.test(e.message) && !e.message.includes(SECRET), argv.join(' '));
    }
  });
});
