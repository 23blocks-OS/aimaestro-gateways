import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { SMTPServer } from 'smtp-server';
import { scanInbox, checkReply, isAgent, hideAddresses, outboundStatus, setSentListener, setSentCopierForTests, sentCopiesIdle, sentCopyOf, OUTBOUND_LIMITS, RETRY_DELAYS_MS } from '../outbound.js';
import { setTransportFactoryForTests, sendViaSmtp, smtpMode, transportOptions, buildMail, SmtpSendError, isTransient } from '../smtp.js';
import { MAX_REFERENCES } from '../inbound-email.js';
import type { SentCopy } from '../sent-copy.js';
import { parse as parseYaml } from 'yaml';
import { parseRouting } from '../mail-config.js';
import type { GatewayConfig } from '../types.js';

// Neutral fixtures: company Acme, tenant "acme". Canary strings (spec 5.1) are searched for in the logs.
const PASS = 'CANARY-SECRET-0123456789';
const SALES = 'acme-sales@acme.aimaestro.local';
const SUBJECT = 'CANARY-SUBJ quote 4711';
const BODY = 'CANARY-BODY the price is 42 per unit.';
const OUTSIDE = 'canary-rcpt@outside.example';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'email-smtp-'));
let key = '';
let cert = '';

// --- Fake SMTP server (implicit TLS, real certificate check against a test CA) ---
let smtp: SMTPServer;
let port = 0;
let connections = 0;
let received: string[] = [];
let rcptErrors: ({ code: number; text: string } | null)[] = [];
let logins: string[] = [];
// The Sent copy step (G12) without IMAP: what it was asked, and what it answers
let sentCopies: Array<{ mailbox: string; user: string; messageId: string }> = [];
let sentCopyAnswer: SentCopy = 'provider';
const PASS2 = 'CANARY-SECRET-HR-987654';

// --- Fake AI Maestro and Mandrill, through fetch ---
let routed: { to: string; subject: string; payload: { message: string } }[] = [];
let mandrill: { message: { from_email: string } }[] = [];
let mandrillReply: () => Promise<Response> = async () => new Response(JSON.stringify([{ email: 'x', status: 'sent', _id: 'm1' }]));
const realFetch = globalThis.fetch;

// --- Captured console ---
let logs: string[] = [];
const realConsole = { log: console.log, warn: console.warn, error: console.error };

const inboxDir = path.join(tmp, 'agent', 'messages', 'inbox');
const stateDir = path.join(tmp, 'state');
const config = {
  amp: { apiKey: 'k', agentAddress: 'email-bot@acme.aimaestro.local', maestroUrl: 'http://maestro.test', defaultAgent: '', tenant: 'acme', inboxDir },
  mandrill: { apiKey: 'md-test', webhookKeys: {} },
  outbound: { pollIntervalMs: 30000 },
  stateDir,
} as unknown as GatewayConfig;

/** The routing file goes through the real schema (mail-config.ts), as at start. */
function loadRouting(): void {
  config.routing = parseRouting(parseYaml(`
routes:
  "billing@acme-mail.example": { agent: acme-finance }
  "jobs@acme.example": { agent: acme-finance }
  "sales@acme.example": { agent: acme-sales }
  "legal@acme-mail.example": { agents: [acme-legal, acme-counsel] }
defaults:
  acme: { agent: acme-desk }
imap:
  timezone: America/New_York
  schedules: { every-5m: { every: 5m } }
  mailboxes:
    acme-desk:
      tenant: acme
      host: imap.acme.example
      authserv_id: mx.acme.example
      credential: acme-desk-login
      smtp: { host: 127.0.0.1, port: ${port} }
      groups:
        all: { schedule: every-5m, default: true, aliases: [sales@acme.example, notlive@acme.example, rolled-back@acme.example] }
      live_aliases:
        - { alias: Sales@Acme.Example, from_uid: 100 }
        - { alias: rolled-back@acme.example, from_uid: 100, until_uid: 200 }
    other-desk:
      tenant: acme
      host: imap.acme.example
      authserv_id: mx.acme.example
      credential: other-desk-login
      smtp: { host: 127.0.0.1, port: ${port} }
      groups: { all: { schedule: every-5m, default: true, aliases: [nocred@acme.example] } }
      live_aliases: [{ alias: nocred@acme.example, from_uid: 1 }]
    acme-hr:
      tenant: acme
      host: imap.acme.example
      authserv_id: mx.acme.example
      credential: acme-hr-login
      smtp: { host: 127.0.0.1, port: ${port} }
      groups: { all: { schedule: every-5m, default: true, aliases: [people@acme.example] } }
      live_aliases: [{ alias: people@acme.example, from_uid: 1 }]
    imap-only:
      tenant: acme
      host: imap.acme.example
      authserv_id: mx.acme.example
      credential: acme-desk-login
      groups: { all: { schedule: every-5m, default: true } }
  outbound:
    send_as:
      "sales@acme.example": { mailbox: acme-desk, agents: [acme-sales] }
      "notlive@acme.example": { mailbox: acme-desk, agents: [acme-sales] }
      "rolled-back@acme.example": { mailbox: acme-desk, agents: [acme-sales] }
      "nocred@acme.example": { mailbox: other-desk, agents: [acme-sales] }
      "nosmtp@acme.example": { mailbox: imap-only, agents: [acme-sales] }
      "people@acme.example": { mailbox: acme-hr, agents: [acme-people] }
      "careers@acme.example": { mailbox: acme-desk, agents: [acme-people], from_name: "Ana from Acme", signature: "Ana · AI team member, Acme\\nacme.example" }
`));
  // careers@ must be live on acme-desk to send by SMTP
  config.routing.imap!.mailboxes.find(m => m.name === 'acme-desk')!.liveAliases.push({ alias: 'careers@acme.example', fromUid: 1, untilUid: null, folder: 'INBOX' });
}

let n = 0;
function request(reply: Record<string, unknown>, sender = SALES, local: Record<string, unknown> = { verification: { state: 'verified' } }): string {
  const dir = path.join(inboxDir, sender.replace(/[@.]/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `msg-${++n}.json`);
  fs.writeFileSync(file, JSON.stringify({
    envelope: { version: '1', id: `amp-${n}`, from: sender, to: 'email-bot', subject: '[EMAIL-REPLY] x', priority: 'normal', timestamp: '' },
    payload: { type: 'emailReply', message: 'send', context: { emailReply: reply } },
    local,
  }));
  return file;
}

function sales(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { from: 'sales@acme.example', fromName: 'Acme Sales', to: OUTSIDE, subject: SUBJECT, body: BODY, inReplyTo: '<orig-1@example.com>', ...extra };
}

function lastConfirmation(): { subject: string; message: string } {
  const r = routed.at(-1);
  assert.ok(r, 'the agent got an answer');
  return { subject: r.subject, message: r.payload.message };
}

function retryFiles(): string[] {
  try { return fs.readdirSync(path.join(stateDir, 'outbound-retry')).filter(f => f.endsWith('.json')); } catch { return []; }
}

before(async () => {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(tmp, 'key.pem'),
    '-out', path.join(tmp, 'cert.pem'), '-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  key = fs.readFileSync(path.join(tmp, 'key.pem'), 'utf-8');
  cert = fs.readFileSync(path.join(tmp, 'cert.pem'), 'utf-8');

  smtp = new SMTPServer({
    secure: true, key, cert, logger: false, authMethods: ['PLAIN', 'LOGIN'],
    onConnect(_s, cb) { connections++; cb(); },
    onAuth(auth, _s, cb) {
      logins.push(auth.username ?? '');
      if (auth.username === 'desk@acme.example' && auth.password === PASS) return cb(null, { user: auth.username });
      if (auth.username === 'people@acme.example' && auth.password === PASS2) return cb(null, { user: auth.username });
      cb(Object.assign(new Error('5.7.8 Username and Password not accepted'), { responseCode: 535 }));
    },
    onRcptTo(_a, _s, cb) {
      const e = rcptErrors.shift();
      if (e) return cb(Object.assign(new Error(e.text), { responseCode: e.code }));
      cb();
    },
    onData(stream, _s, cb) {
      let raw = '';
      stream.on('data', (c: Buffer) => { raw += c.toString(); });
      stream.on('end', () => { received.push(raw); cb(); });
    },
  });
  smtp.on('error', () => { /* the untrusted-certificate test drops the TLS handshake on purpose */ });
  await new Promise<void>(r => smtp.listen(0, '127.0.0.1', () => r()));
  port = (smtp.server.address() as { port: number }).port;

  loadRouting();

  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/api/v1/route')) { routed.push(JSON.parse(String(init?.body))); return new Response('{}'); }
    if (u.includes('mandrillapp.com')) { mandrill.push(JSON.parse(String(init?.body))); return mandrillReply(); }
    if (u.includes('/api/agents/email-index')) {
      return new Response(JSON.stringify({
        'desk@acme-mail.example': { agentId: 'a1', agentName: 'acme-desk', displayName: 'Desk', primary: true },
        'ops@acme-mail.example': { agentId: 'a2', agentName: 'ops', address: 'acme-ops@acme.aimaestro.local', displayName: 'Ops', primary: true },
      }));
    }
    throw new Error(`unexpected fetch ${u}`);
  }) as typeof fetch;

  for (const level of ['log', 'warn', 'error'] as const) {
    console[level] = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  }
});

after(async () => {
  Object.assign(console, realConsole);
  globalThis.fetch = realFetch;
  setTransportFactoryForTests(null);
  setSentCopierForTests(null);
  await new Promise<void>(r => smtp.close(() => r()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(inboxDir, { recursive: true, force: true });
  config.mailboxCredentials = { 'acme-desk-login': { username: 'desk@acme.example', password: PASS }, 'acme-hr-login': { username: 'people@acme.example', password: PASS2 } };
  delete config.routing.allowedRecipients;
  process.env.MAIL_SMTP_MODE = 'live';
  setTransportFactoryForTests(o => nodemailer.createTransport({ ...o, tls: { ...o.tls, ca: cert } }));
  connections = 0; received = []; rcptErrors = []; logins = []; routed = []; mandrill = []; logs = [];
  sentCopies = []; sentCopyAnswer = 'provider';
  setSentCopierForTests(async (mailbox, cred, mail) => { sentCopies.push({ mailbox: mailbox.name, user: cred.user, messageId: mail.messageId }); return sentCopyAnswer; });
  mandrillReply = async () => new Response(JSON.stringify([{ email: 'x', status: 'sent', _id: 'm1' }]));
});

function assertCleanLogs(): void {
  const all = logs.join('\n');
  assert.ok(!all.includes(SUBJECT), 'no subject in logs');
  assert.ok(!all.includes(BODY), 'no body in logs');
  assert.ok(!all.includes(PASS), 'no app password in logs');
  assert.ok(!all.includes(OUTSIDE), 'no outside address in logs');
}

describe('SMTP send-as, live', () => {
  it('sends as the alias with threading headers and answers [EMAIL-SENT]', async () => {
    const file = request(sales());
    await scanInbox(config);
    assert.strictEqual(received.length, 1);
    const raw = received[0];
    assert.match(raw, /^From: Acme Sales <sales@acme\.example>$/m);
    assert.match(raw, /^In-Reply-To: <orig-1@example\.com>$/m);
    assert.match(raw, /^References: <orig-1@example\.com>$/m);
    assert.match(raw, /^Message-ID: <[0-9a-f-]+@acme\.example>$/m);
    assert.strictEqual(mandrill.length, 0);
    assert.match(lastConfirmation().subject, /^\[EMAIL-SENT\]/);
    assert.ok(!fs.existsSync(file));
    const ledger = fs.readFileSync(path.join(stateDir, 'sent-ledger.jsonl'), 'utf-8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepStrictEqual(ledger.map(l => [l.alias, l.recipientDomain, l.transport, l.status]), [['sales@acme.example', 'outside.example', 'smtp', 'sent']]);
    assert.ok(!JSON.stringify(ledger).includes(SUBJECT));
    assertCleanLogs();
  });

  it('a send the server took tells the sent listener (the urgent watchdog ack); a refused send does not', async () => {
    const seen: Array<[string, string | undefined]> = [];
    setSentListener((agent, inReplyTo) => seen.push([agent, inReplyTo]));
    try {
      request(sales(), 'acme-finance@acme.aimaestro.local');
      await scanInbox(config);
      assert.deepStrictEqual(seen, [], 'refused: no ack');
      process.env.MAIL_SMTP_MODE = 'shadow';
      request(sales());
      await scanInbox(config);
      assert.match(lastConfirmation().message, /gateway in shadow mode/);
      assert.deepStrictEqual(seen, [], 'shadow: no ack');
      process.env.MAIL_SMTP_MODE = 'live';
      request(sales());
      await scanInbox(config);
      assert.deepStrictEqual(seen, [[SALES, '<orig-1@example.com>']]);
    } finally {
      setSentListener(null);
    }
  });

  it('files intake: a request whose sender AI Maestro did not verify is never sent nor answered', async () => {
    const before = routed.length;
    const files = [request(sales(), SALES, {}), request(sales(), SALES, { verification: { state: 'unverified' } }), request(sales(), SALES, { verification: { state: 'bad' } })];
    await scanInbox(config);
    assert.strictEqual(received.length, 0);
    assert.strictEqual(mandrill.length, 0);
    assert.strictEqual(routed.length, before, 'no answer');
    assert.ok(files.every((f) => !fs.existsSync(f)), 'removed, not read again');
    assert.ok(logs.some(l => l.includes('did not verify')));
  });

  it('refuses an agent that is not in the alias agents, and a look-alike on another domain', async () => {
    for (const sender of ['acme-finance@acme.aimaestro.local', 'acme-sales@other.example']) {
      request(sales(), sender);
      await scanInbox(config);
      assert.match(lastConfirmation().subject, /^\[EMAIL-FAILED\]/);
      assert.match(lastConfirmation().message, /not allowed to send as sales@acme\.example/);
      assert.strictEqual(routed.at(-1)?.to, sender);
    }
    assert.strictEqual(connections, 0);
    assert.strictEqual(mandrill.length, 0);
    assert.ok(logs.some(l => l.includes('AUDIT send-as refused')));
  });

  it('retries a 4xx after 1, 5 and 15 minutes with the same Message-ID, then answers [EMAIL-FAILED]', async () => {
    rcptErrors = Array.from({ length: 4 }, () => ({ code: 450, text: '4.2.1 try later' }));
    const t0 = 1_000_000;
    const file = request(sales());
    await scanInbox(config, t0);
    assert.ok(!fs.existsSync(file), 'moved out of the inbox');
    assert.strictEqual(routed.length, 0, 'no answer while a retry is pending');
    const first = JSON.parse(fs.readFileSync(path.join(stateDir, 'outbound-retry', retryFiles()[0]), 'utf-8'));
    assert.strictEqual(first.attempt, 2);

    await scanInbox(config, t0 + RETRY_DELAYS_MS[0] - 1);
    assert.strictEqual(connections, 1, 'not retried before its time');

    // Monitoring (spec 3.13 rule 6): the inbox was read, and the retry's age counts from its first attempt
    assert.strictEqual(outboundStatus().lastReadOkAt, t0 + RETRY_DELAYS_MS[0] - 1);
    assert.deepStrictEqual(outboundStatus().retryBacklog, 1);
    assert.strictEqual(outboundStatus().oldestRetryAt, t0);

    let t = t0;
    for (const delay of RETRY_DELAYS_MS) {
      t += delay;
      await scanInbox(config, t);
      if (retryFiles().length) {
        const rec = JSON.parse(fs.readFileSync(path.join(stateDir, 'outbound-retry', retryFiles()[0]), 'utf-8'));
        assert.strictEqual(rec.messageId, first.messageId);
        assert.strictEqual(rec.firstAt, t0, 'kept across attempts');
        assert.strictEqual(outboundStatus().oldestRetryAt, t0);
      }
    }
    await scanInbox(config, t + 1);
    assert.strictEqual(outboundStatus().retryBacklog, 0);
    assert.strictEqual(connections, 4);
    assert.deepStrictEqual(retryFiles(), []);
    assert.strictEqual(routed.length, 1);
    assert.match(lastConfirmation().subject, /^\[EMAIL-FAILED\]/);
    assert.match(lastConfirmation().message, /try later/);
  });

  it('an AMP inbox folder that does not exist yet is a good read of nothing (monitoring, spec 3.13)', async () => {
    await scanInbox({ ...config, amp: { ...config.amp, inboxDir: path.join(tmp, 'no-such-inbox') } } as GatewayConfig, 98765);
    assert.strictEqual(outboundStatus().lastReadOkAt, 98765);
  });

  it('a retry that succeeds sends the Message-ID it was given the first time', async () => {
    rcptErrors = [{ code: 451, text: '4.3.0 busy' }];
    request(sales());
    await scanInbox(config, 0);
    const rec = JSON.parse(fs.readFileSync(path.join(stateDir, 'outbound-retry', retryFiles()[0]), 'utf-8'));
    await scanInbox(config, RETRY_DELAYS_MS[0]);
    assert.strictEqual(received.length, 1);
    assert.ok(received[0].includes(`Message-ID: ${rec.messageId}`));
    assert.match(lastConfirmation().subject, /^\[EMAIL-SENT\]/);
    assert.deepStrictEqual(retryFiles(), []);
  });

  it('a 5xx fails at once, without a retry, and the echoed address stays out of the logs', async () => {
    rcptErrors = [{ code: 550, text: `5.1.1 <${OUTSIDE}>: no such user` }];
    request(sales());
    await scanInbox(config);
    assert.match(lastConfirmation().subject, /^\[EMAIL-FAILED\]/);
    assert.match(lastConfirmation().message, /no such user/);
    assert.deepStrictEqual(retryFiles(), []);
    assertCleanLogs();
  });

  it('a recipient the server refuses while it takes the others is named in [EMAIL-SENT], not retried', async () => {
    rcptErrors = [null, { code: 550, text: '5.1.1 no such user' }];
    request(sales({ cc: 'gone@outside.example' }));
    await scanInbox(config);
    assert.strictEqual(received.length, 1);
    assert.match(lastConfirmation().subject, /^\[EMAIL-SENT\]/);
    assert.match(lastConfirmation().message, /Status: partial[\s\S]*Not delivered to \(refused by the server\): gone@outside\.example/);
    assert.deepStrictEqual(retryFiles(), []);
    const ledger = fs.readFileSync(path.join(stateDir, 'sent-ledger.jsonl'), 'utf-8');
    assert.match(ledger, /"status":"partial"/);
  });

  it('the same request sent again (a crash before it was removed) keeps its Message-ID', async () => {
    const file = request(sales());
    const copy = fs.readFileSync(file);
    await scanInbox(config);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, copy);
    await scanInbox(config);
    const ids = received.map(r => /^Message-ID: (.*)$/m.exec(r)?.[1]?.trim());
    assert.strictEqual(ids.length, 2);
    assert.strictEqual(ids[0], ids[1]);
  });

  it('a refused login fails at once and the password is in no log or answer', async () => {
    config.mailboxCredentials = { 'acme-desk-login': { username: 'desk@acme.example', password: `wrong-${PASS}` } };
    request(sales());
    await scanInbox(config);
    assert.match(lastConfirmation().subject, /^\[EMAIL-FAILED\]/);
    assert.deepStrictEqual(retryFiles(), []);
    assert.ok(!JSON.stringify(routed).includes(PASS));
    assertCleanLogs();
  });

  it('refuses an alias that is not live on the gateway, or was rolled back', async () => {
    for (const from of ['notlive@acme.example', 'rolled-back@acme.example']) {
      request(sales({ from }));
      await scanInbox(config);
      assert.match(lastConfirmation().message, /alias not live on the gateway/);
    }
    assert.strictEqual(connections, 0);
    assert.strictEqual(mandrill.length, 0);
  });

  it('a send_as through a mailbox without smtp is left out of the configuration, so it cannot send', async () => {
    assert.match(config.routing.imap?.sendAsErrors['nosmtp@acme.example'] || '', /imap-only has no smtp/);
    request(sales({ from: 'nosmtp@acme.example' }));
    await scanInbox(config);
    assert.match(lastConfirmation().message, /not a send-as alias: nosmtp@acme\.example/);
    assert.strictEqual(connections, 0);
  });

  it('an imap section refused as a whole stops SMTP too', async () => {
    const saved = config.routing;
    config.routing = parseRouting(parseYaml('imap: { timezone: Not/AZone, outbound: { send_as: {} } }'));
    try {
      request(sales());
      await scanInbox(config);
    } finally {
      config.routing = saved;
    }
    assert.strictEqual(connections, 0);
    assert.match(lastConfirmation().message, /not allowed to send as sales@acme\.example/);
  });

  it('a mailbox with no credential fails the send, not the gateway', async () => {
    request(sales({ from: 'nocred@acme.example' }));
    await scanInbox(config);
    assert.match(lastConfirmation().message, /no credential for mailbox other-desk/);
    assert.strictEqual(connections, 0);
  });
});

describe('send-as per agent and per mailbox (company records)', () => {
  const PEOPLE = 'acme-people@acme.aimaestro.local';
  it('an agent sends from each of its own addresses, each through the SMTP account of the From\'s mailbox', async () => {
    request({ from: 'people@acme.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, PEOPLE);
    await scanInbox(config);
    request({ from: 'careers@acme.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, PEOPLE);
    await scanInbox(config);
    assert.strictEqual(received.length, 2);
    assert.match(received[0], /^From: people@acme\.example$/m);
    assert.match(received[1], /^From: Ana from Acme <careers@acme\.example>$/m);
    assert.deepStrictEqual(logins, ['people@acme.example', 'desk@acme.example']);
    assert.ok(!logs.join('\n').includes(PASS2));
  });

  it('another mailbox\'s alias stays closed to an agent not in its agents', async () => {
    request({ from: 'people@acme.example', to: OUTSIDE, subject: SUBJECT, body: BODY });
    await scanInbox(config);
    assert.match(lastConfirmation().message, /not allowed to send as people@acme\.example/);
    assert.strictEqual(connections, 0);
  });

  it('an agent with no send_as entry may not send: a copy-only agent is refused, the route\'s agent is not', async () => {
    request({ from: 'legal@acme-mail.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-counsel@acme.aimaestro.local');
    await scanInbox(config);
    assert.match(lastConfirmation().message, /not allowed to send as legal@acme-mail\.example/);
    assert.strictEqual(mandrill.length, 0);
    request({ from: 'legal@acme-mail.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-legal@acme.aimaestro.local');
    await scanInbox(config);
    assert.strictEqual(mandrill.length, 1);
  });
});

describe('outbound recipient allow-list (imap.outbound.allowed_recipients)', () => {
  it('a To, Cc or Bcc outside the list is refused with [EMAIL-FAILED], on SMTP and on Mandrill', async () => {
    config.routing.allowedRecipients = ['@partner.example', 'auditor@outside.example'];
    const cases: Array<[Record<string, unknown>, string]> = [
      [sales(), SALES], // SMTP: to outside
      [sales({ to: 'a@partner.example', cc: 'b@partner.example, x@evil.example' }), SALES],
      [sales({ to: 'a@partner.example', bcc: 'a@partner.example.evil' }), SALES],
      [{ from: 'billing@acme-mail.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-finance@acme.aimaestro.local'], // Mandrill
    ];
    for (const [reply, sender] of cases) {
      request(reply, sender);
      await scanInbox(config);
      assert.match(lastConfirmation().subject, /^\[EMAIL-FAILED\]/);
      assert.match(lastConfirmation().message, /not on the company's allowed recipient list/);
    }
    assert.strictEqual(connections, 0);
    assert.strictEqual(mandrill.length, 0);
    assert.ok(logs.some(l => l.includes('AUDIT recipient refused')));
    assertCleanLogs();
  });

  it('recipients all on the list are sent; no list means no restriction', async () => {
    config.routing.allowedRecipients = ['@partner.example', 'auditor@outside.example'];
    request(sales({ to: 'A@Partner.Example', cc: 'auditor@outside.example' }));
    await scanInbox(config);
    assert.strictEqual(received.length, 1);
    delete config.routing.allowedRecipients;
    request(sales());
    await scanInbox(config);
    assert.strictEqual(received.length, 2);
  });

  it('the list is validated with the file: a bad or empty list refuses the routing file', () => {
    const base = { imap: { timezone: 'UTC', schedules: { s: { every: '5m' } }, mailboxes: {}, outbound: {} as Record<string, unknown> } };
    base.imap.outbound.allowed_recipients = ['@partner.example', 'x@y.example'];
    assert.deepStrictEqual(parseRouting(base).allowedRecipients, ['@partner.example', 'x@y.example']);
    for (const bad of [[], ['partner.example'], ['@nodot'], 'x@y.example']) {
      base.imap.outbound.allowed_recipients = bad;
      assert.throws(() => parseRouting(base), /allowed_recipients/);
    }
    delete base.imap.outbound.allowed_recipients;
    assert.strictEqual(parseRouting(base).allowedRecipients, undefined);
    // A misspelt key or a list-shaped outbound must not drop the list silently for Mandrill
    base.imap.outbound = { allowed_recipient: ['@partner.example'] };
    assert.throws(() => parseRouting(base), /imap.outbound: unknown key "allowed_recipient"/);
    (base.imap as any).outbound = [{ allowed_recipients: ['@partner.example'] }];
    assert.throws(() => parseRouting(base), /imap.outbound must be a map/);
  });
});

describe('SMTP modes', () => {
  it('shadow checks and logs, sends nothing, and answers "gateway in shadow mode"', async () => {
    process.env.MAIL_SMTP_MODE = 'shadow';
    request(sales());
    await scanInbox(config);
    assert.strictEqual(connections, 0);
    assert.strictEqual(mandrill.length, 0);
    assert.match(lastConfirmation().subject, /^\[EMAIL-FAILED\]/);
    assert.match(lastConfirmation().message, /gateway in shadow mode/);
    assert.ok(logs.some(l => l.includes('shadow smtp alias=sales@acme.example') && l.includes('rcpt=outside.example')));
    assert.ok(!fs.existsSync(path.join(stateDir, 'sent-ledger.jsonl')));
    assertCleanLogs();
  });

  it('shadow still refuses a non-owner', async () => {
    process.env.MAIL_SMTP_MODE = 'shadow';
    request(sales(), 'acme-finance@acme.aimaestro.local');
    await scanInbox(config);
    assert.match(lastConfirmation().message, /not allowed to send as/);
  });

  it('off (the default): a send-as alias is refused, never sent through Mandrill (spec 3.7, point 10)', async () => {
    delete process.env.MAIL_SMTP_MODE;
    request(sales());
    await scanInbox(config);
    assert.strictEqual(connections, 0);
    assert.strictEqual(mandrill.length, 0);
    assert.match(lastConfirmation().subject, /^\[EMAIL-FAILED\]/);
    assert.match(lastConfirmation().message, /never sent through Mandrill/);
  });

  it('parses MAIL_SMTP_MODE, anything unknown is off', () => {
    assert.strictEqual(smtpMode(''), 'off');
    assert.strictEqual(smtpMode('LIVE'), 'live');
    assert.strictEqual(smtpMode('shadow'), 'shadow');
    assert.strictEqual(smtpMode('yes'), 'off');
  });
});

describe('Mandrill outbound', () => {
  it('a send Mandrill took tells the sent listener (the urgent watchdog ack); a rejected one does not', async () => {
    const seen: Array<[string, string | undefined]> = [];
    setSentListener((agent, inReplyTo) => seen.push([agent, inReplyTo]));
    try {
      const finance = 'acme-finance@acme.aimaestro.local';
      mandrillReply = async () => new Response(JSON.stringify([{ email: 'x', status: 'rejected', reject_reason: 'unsigned', _id: 'm0' }]));
      request({ from: 'billing@acme-mail.example', to: OUTSIDE, subject: SUBJECT, body: BODY, inReplyTo: '<urgent-1@outside.example>' }, finance);
      await scanInbox(config);
      assert.deepStrictEqual(seen, [], 'rejected: no ack');
      mandrillReply = async () => new Response(JSON.stringify([{ email: 'x', status: 'sent', _id: 'm1' }]));
      request({ from: 'billing@acme-mail.example', to: OUTSIDE, subject: SUBJECT, body: BODY, inReplyTo: '<urgent-1@outside.example>' }, finance);
      await scanInbox(config);
      assert.strictEqual(mandrill.length, 2);
      assert.deepStrictEqual(seen, [[finance, '<urgent-1@outside.example>']]);
    } finally {
      setSentListener(null);
    }
  });

  it('sends from an address routed to the requesting agent', async () => {
    request({ from: 'billing@acme-mail.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-finance@acme.aimaestro.local');
    await scanInbox(config);
    assert.strictEqual(mandrill.length, 1);
    assert.match(lastConfirmation().subject, /^\[EMAIL-SENT\]/);
    assertCleanLogs();
  });

  it('refuses an address routed to another agent, or only covered by the tenant default', async () => {
    for (const from of ['billing@acme-mail.example', 'anything@acme-mail.example']) {
      request({ from, to: OUTSIDE, subject: SUBJECT, body: BODY });
      await scanInbox(config);
      assert.match(lastConfirmation().message, new RegExp(`not allowed to send as ${from}`));
    }
    assert.strictEqual(mandrill.length, 0);
  });

  it('a company address that is not a send_as alias is refused, even when it routes to the agent', async () => {
    request({ from: 'jobs@acme.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-finance@acme.aimaestro.local');
    await scanInbox(config);
    assert.match(lastConfirmation().message, /not a send-as alias/);
    assert.strictEqual(mandrill.length, 0);
  });

  it('without Mandrill, a from that is not a send-as alias is refused', async () => {
    const noMandrill = { ...config, mandrill: { apiKey: '', webhookKeys: {} } } as GatewayConfig;
    request({ from: 'billing@acme-mail.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-finance@acme.aimaestro.local');
    await scanInbox(noMandrill);
    assert.match(lastConfirmation().message, /Mandrill is not configured/);
    assert.strictEqual(mandrill.length, 0);
  });

  it('a send that throws answers [EMAIL-FAILED] and removes the request', async () => {
    mandrillReply = async () => { throw new Error('connect ECONNREFUSED'); };
    const file = request({ from: 'billing@acme-mail.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-finance@acme.aimaestro.local');
    await scanInbox(config);
    assert.match(lastConfirmation().subject, /^\[EMAIL-FAILED\]/);
    assert.match(lastConfirmation().message, /ECONNREFUSED/);
    assert.ok(!fs.existsSync(file));
  });

  it('a Mandrill error answer is reduced to its status and error name (it can echo the message)', async () => {
    mandrillReply = async () => new Response(JSON.stringify({ status: 'error', name: 'ValidationError', message: `bad recipient ${OUTSIDE}, subject ${SUBJECT}` }), { status: 500 });
    request({ from: 'billing@acme-mail.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-finance@acme.aimaestro.local');
    await scanInbox(config);
    assert.match(lastConfirmation().message, /Mandrill API error 500 \(ValidationError\)/);
    assert.ok(!lastConfirmation().message.includes(OUTSIDE));
    assert.ok(!logs.join('\n').includes(OUTSIDE), 'the outside address is not logged');
  });

  it('the AI Maestro email index decides who owns an address, by name or by full address', async () => {
    request({ from: 'desk@acme-mail.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-desk@acme.aimaestro.local');
    request({ from: 'ops@acme-mail.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-ops@acme.aimaestro.local');
    await scanInbox(config);
    assert.strictEqual(mandrill.length, 2);
    request({ from: 'desk@acme-mail.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-finance@acme.aimaestro.local');
    await scanInbox(config);
    assert.strictEqual(mandrill.length, 2);
    assert.match(lastConfirmation().message, /not allowed to send as desk@acme-mail\.example/);
  });

  it('an incomplete request answers [EMAIL-FAILED] instead of vanishing', async () => {
    request({ from: 'billing@acme-mail.example', to: 'buyer@example.com' }, 'acme-finance@acme.aimaestro.local');
    await scanInbox(config);
    assert.match(lastConfirmation().message, /incomplete emailReply/);
  });
});

describe('request checks, both transports', () => {
  const injected = '\r\nBcc: victim@example.net';
  const cases: [string, Record<string, unknown>][] = [
    ['subject', { subject: `Hi${injected}` }],
    ['fromName', { fromName: `Acme${injected}` }],
    ['to', { to: `buyer@example.com${injected}` }],
    ['cc', { cc: `cc@example.com${injected}` }],
    ['inReplyTo', { inReplyTo: `<x@example.com>${injected}` }],
    ['subject', { subject: 'Hi\nX-Evil: 1' }],
    ['attachment', { attachments: [{ name: `a.pdf${injected}`, type: 'application/pdf', content: 'AAAA' }] }],
  ];
  for (const [field, extra] of cases) {
    it(`refuses a line break in ${field}, on SMTP and on Mandrill`, async () => {
      request(sales(extra));
      request({ from: 'billing@acme-mail.example', to: OUTSIDE, subject: SUBJECT, body: BODY, ...extra }, 'acme-finance@acme.aimaestro.local');
      await scanInbox(config);
      assert.strictEqual(routed.length, 2);
      for (const r of routed) assert.match(r.payload.message, /line break or control character/);
      assert.strictEqual(connections, 0);
      assert.strictEqual(mandrill.length, 0);
    });
  }

  it('checkReply: addresses, types and size', () => {
    const ok = { from: 'sales@acme.example', to: 'buyer@example.com', subject: 's', body: 'b' };
    assert.strictEqual(checkReply(ok), null);
    assert.strictEqual(checkReply({ ...ok, cc: 'a@example.com, b@example.org' }), null);
    assert.strictEqual(checkReply({ ...ok, to: 'Buyer <buyer@example.com>' }), 'invalid to address');
    assert.strictEqual(checkReply({ ...ok, to: 'a@example.com, b@example.com' }), 'invalid to address');
    assert.strictEqual(checkReply({ ...ok, from: 'sales@acme' }), 'invalid from address');
    assert.strictEqual(checkReply({ ...ok, bcc: 'a@example.com,,' }), 'invalid bcc address');
    assert.strictEqual(checkReply({ ...ok, to: ['buyer@example.com'] as unknown as string }), 'to is not text');
    assert.strictEqual(checkReply({ ...ok, attachments: [{ name: 'a', type: 't' }] as never }), 'attachment needs name, type and content');
    for (const extra of [{ path: '/etc/passwd' }, { href: 'http://x.example/' }, { raw: 'x' }]) {
      assert.strictEqual(checkReply({ ...ok, attachments: [{ name: 'a', type: 't', content: 'AAAA', ...extra }] as never }), 'attachment may have only name, type and content');
    }
    const L = OUTBOUND_LIMITS;
    assert.strictEqual(checkReply({ ...ok, body: 'x'.repeat(L.maxOutboundBytes) }), null);
    assert.strictEqual(checkReply({ ...ok, body: 'x'.repeat(L.maxOutboundBytes + 1) }), 'message larger than 20 MB');
    const list = (k: number) => Array.from({ length: k }, (_, i) => `r${i}@example.com`).join(', ');
    assert.strictEqual(checkReply({ ...ok, cc: list(L.maxRecipients - 1) }), null);
    assert.strictEqual(checkReply({ ...ok, cc: list(L.maxRecipients - 10), bcc: list(10) }), 'more than 50 recipients');
    const att = (content: string) => ({ name: 'a.txt', type: 'text/plain', content });
    assert.strictEqual(checkReply({ ...ok, attachments: Array.from({ length: L.maxAttachments }, () => att('AAAA')) }), null);
    assert.strictEqual(checkReply({ ...ok, attachments: Array.from({ length: L.maxAttachments + 1 }, () => att('AAAA')) }), 'more than 20 attachments');
    assert.strictEqual(checkReply({ ...ok, attachments: [att('A'.repeat(L.maxAttachmentBytes + 1))] }), 'attachment larger than 20 MB');
  });

  it('refuses an oversize message before any transport', async () => {
    request(sales({ body: 'x'.repeat(OUTBOUND_LIMITS.maxOutboundBytes + 1) }));
    await scanInbox(config);
    assert.match(lastConfirmation().message, /message larger than 20 MB/);
    assert.strictEqual(connections, 0);
  });

  it('isAgent: an agent name matches only its full AMP address', () => {
    assert.ok(isAgent('acme-sales@acme.aimaestro.local', 'acme-sales', 'acme'));
    assert.ok(!isAgent('acme-sales@local', 'acme-sales', 'acme'));
    assert.ok(isAgent('Acme-Sales@ACME.aimaestro.local', 'acme-sales', 'acme'));
    assert.ok(!isAgent('acme-sales@other.aimaestro.local', 'acme-sales', 'acme'));
    assert.ok(!isAgent('acme-sales-2@acme.aimaestro.local', 'acme-sales', 'acme'));
  });
});

describe('send-as configuration (mail-config.ts)', () => {
  const base = (mailbox: string, outbound: string) => parseRouting(parseYaml(`
defaults: { acme: { agent: acme-desk } }
imap:
  schedules: { s: { every: 5m } }
  mailboxes:
    m:
      tenant: acme
      host: imap.acme.example
      authserv_id: mx.acme.example
      credential: c
      groups: { all: { schedule: s, default: true, aliases: [sales@acme.example] } }
${mailbox}
  outbound:
${outbound}
`)).imap!;

  it('reads smtp, live_aliases and send_as', () => {
    const imap = base('      smtp: { host: smtp.acme.example }\n      live_aliases: [{ alias: sales@acme.example, from_uid: 7 }]',
      '    send_as: { "Sales@Acme.Example": { mailbox: m, agents: [acme-sales] } }');
    assert.deepStrictEqual(imap.mailboxes[0].smtp, { host: 'smtp.acme.example', port: 465 });
    assert.deepStrictEqual(imap.mailboxes[0].liveAliases, [{ alias: 'sales@acme.example', fromUid: 7, untilUid: null, folder: 'INBOX' }]);
    assert.deepStrictEqual(imap.sendAs, { 'sales@acme.example': { mailbox: 'm', agents: ['acme-sales'], fromName: null, signature: null } });
  });

  it('reads from_name, signature (G13) and max_sends_per_day (G14)', () => {
    const imap = base('      smtp: { host: smtp.acme.example }\n      max_sends_per_day: 1800',
      '    send_as: { "sales@acme.example": { mailbox: m, agents: [acme-sales], from_name: " Ana from Acme ", signature: "Ana · AI team member\\r\\nAcme" } }');
    assert.deepStrictEqual(imap.sendAs['sales@acme.example'], { mailbox: 'm', agents: ['acme-sales'], fromName: 'Ana from Acme', signature: 'Ana · AI team member\nAcme' });
    assert.strictEqual(imap.mailboxes[0].limits.maxSendsPerDay, 1800);
    assert.strictEqual(base('      smtp: { host: smtp.acme.example }', '    send_as: {}').mailboxes[0].limits.maxSendsPerDay, null);
  });

  it('leaves out a send_as whose from_name or signature could break a header (G13)', () => {
    const imap = base('      smtp: { host: smtp.acme.example }',
      '    send_as:\n' +
      '      "a@acme.example": { mailbox: m, agents: [x], from_name: "Ana\\r\\nBcc: victim@outside.example" }\n' +
      '      "b@acme.example": { mailbox: m, agents: [x], signature: "ok\\u0000" }\n' +
      '      "c@acme.example": { mailbox: m, agents: [x], from_name: 7 }\n' +
      '      "d@acme.example": { mailbox: m, agents: [x], from_name: "" }\n' +
      '      "e@acme.example": { mailbox: m, agents: [x], signature: "two\\nlines" }');
    assert.deepStrictEqual(Object.keys(imap.sendAs), ['e@acme.example']);
    assert.match(imap.sendAsErrors['a@acme.example'], /from_name holds a line break/);
    assert.match(imap.sendAsErrors['b@acme.example'], /signature holds a control character/);
    assert.match(imap.sendAsErrors['c@acme.example'], /from_name must be text/);
    assert.match(imap.sendAsErrors['d@acme.example'], /from_name must be 1 to 100 characters/);
  });

  it('refuses a max_sends_per_day that is not a positive whole number', () => {
    const imap = base('      smtp: { host: smtp.acme.example }\n      max_sends_per_day: 0', '    send_as: {}');
    assert.match(imap.mailboxErrors.m, /max_sends_per_day must be a positive whole number/);
  });

  it('leaves out a send_as with an unknown mailbox or no agents, and keeps the rest', () => {
    const imap = base('      smtp: { host: smtp.acme.example }',
      '    send_as:\n      "a@acme.example": { mailbox: nope, agents: [x] }\n      "b@acme.example": { mailbox: m, agents: [] }\n      "c@acme.example": { mailbox: m, agents: [x] }');
    assert.deepStrictEqual(Object.keys(imap.sendAs), ['c@acme.example']);
    assert.match(imap.sendAsErrors['a@acme.example'], /"nope" is not a valid mailbox/);
    assert.match(imap.sendAsErrors['b@acme.example'], /at least one agent/);
  });

  it('stops the mailbox for a bad smtp or live_aliases entry', () => {
    for (const [extra, why] of [
      ['      smtp: { host: h, tls: false }', /smtp: unknown key "tls"/],
      ['      live_aliases: [{ alias: other@acme.example, from_uid: 1 }]', /in no group of this mailbox/],
      ['      live_aliases: [{ alias: sales@acme.example, from_uid: 9, until_uid: 3 }]', /until_uid must be a whole number not below from_uid/],
    ] as const) {
      const imap = base(extra, '    send_as: {}');
      assert.strictEqual(imap.mailboxes.length, 0);
      assert.match(imap.mailboxErrors.m, why);
    }
  });
});

describe('no request is dropped silently', () => {
  it('a retry that cannot be queued answers [EMAIL-FAILED]', async () => {
    rcptErrors = [{ code: 450, text: '4.2.1 try later' }];
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'outbound-retry'), 'not a folder');
    const file = request(sales());
    await scanInbox(config);
    assert.match(lastConfirmation().message, /retry could not be queued/);
    assert.ok(!fs.existsSync(file));
  });

  it('a corrupt retry file is set aside and the inbox is still read', async () => {
    fs.mkdirSync(path.join(stateDir, 'outbound-retry'), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'outbound-retry', 'x.json'), '{nope');
    request(sales());
    await scanInbox(config);
    assert.ok(fs.existsSync(path.join(stateDir, 'outbound-retry', 'x.json.corrupt')));
    assert.match(lastConfirmation().subject, /^\[EMAIL-SENT\]/);
  });

  it('a request that cannot be removed after sending is not sent again', { skip: process.getuid?.() === 0 }, async () => {
    const file = request(sales());
    fs.chmodSync(path.dirname(file), 0o500);
    try {
      await scanInbox(config);
      await scanInbox(config);
    } finally {
      fs.chmodSync(path.dirname(file), 0o700);
    }
    assert.strictEqual(received.length, 1);
  });

  it('hideAddresses keeps only the domain', () => {
    assert.strictEqual(hideAddresses(`550 <${OUTSIDE}>: no such user`), '550 <<address at outside.example>>: no such user');
  });
});

describe('SMTP transport', () => {
  it('uses implicit TLS with the certificate checked', async () => {
    const o = transportOptions({ host: '127.0.0.1', port }, { user: 'desk@acme.example', pass: PASS });
    assert.strictEqual(o.secure, true);
    assert.strictEqual((o.tls as { rejectUnauthorized?: boolean }).rejectUnauthorized, true);
    setTransportFactoryForTests(null); // the fake server's certificate is not trusted now
    const mail = buildMail({ alias: 'sales@acme.example', to: 'buyer@example.com', subject: 's', body: 'b' }, '<t@acme.example>');
    await assert.rejects(sendViaSmtp({ host: '127.0.0.1', port }, { user: 'desk@acme.example', pass: PASS }, mail), SmtpSendError);
    assert.strictEqual(received.length, 0);
  });

  it('sorts errors: 4xx, timeouts and lost connections retry; 5xx and a refused login do not', () => {
    assert.strictEqual(isTransient({ responseCode: 421 }), true);
    assert.strictEqual(isTransient({ code: 'ETIMEDOUT' }), true);
    assert.strictEqual(isTransient({ code: 'ECONNECTION' }), true);
    assert.strictEqual(isTransient({ responseCode: 554 }), false);
    assert.strictEqual(isTransient({ code: 'EAUTH' }), false);
    assert.strictEqual(isTransient({ code: 'EENVELOPE' }), false);
  });

  it('takes the password out of any error text', async () => {
    setTransportFactoryForTests(() => { throw new Error(`login ${PASS} refused`); });
    const mail = buildMail({ alias: 'sales@acme.example', to: 'buyer@example.com', subject: 's', body: 'b' }, '<t@acme.example>');
    await assert.rejects(sendViaSmtp({ host: '127.0.0.1', port }, { user: 'u', pass: PASS }, mail), (e: Error) => {
      assert.ok(!e.message.includes(PASS));
      assert.match(e.message, /login \*\*\* refused/);
      return true;
    });
  });

  it('takes the password out before the error line is cut (a password across the cut leaks no start)', async () => {
    setTransportFactoryForTests(() => { throw new Error(`${'x'.repeat(285)} ${PASS} refused`); });
    const mail = buildMail({ alias: 'sales@acme.example', to: 'buyer@example.com', subject: 's', body: 'b' }, '<t@acme.example>');
    await assert.rejects(sendViaSmtp({ host: '127.0.0.1', port }, { user: 'u', pass: PASS }, mail), (e: Error) => {
      assert.ok(!e.message.includes(PASS.slice(0, 4)), e.message.slice(-40));
      return true;
    });
  });

  it('an agent cannot turn an attachment into a file read', () => {
    const mail = buildMail({ alias: 'sales@acme.example', to: 'b@example.com', subject: 's', body: 'b',
      attachments: [{ name: 'x', type: 't', content: 'AAAA', path: '/etc/passwd' } as never] }, '<t@acme.example>');
    assert.deepStrictEqual(Object.keys(mail.attachments[0]).sort(), ['content', 'contentType', 'encoding', 'filename']);
    assert.strictEqual(mail.disableFileAccess, true);
    assert.strictEqual(mail.disableUrlAccess, true);
  });
});

describe('threads, sender name, Sent copy and the daily cap (G11, G12, G13, G14)', () => {
  const PEOPLE = 'acme-people@acme.aimaestro.local';
  const ledger = () => fs.readFileSync(path.join(stateDir, 'sent-ledger.jsonl'), 'utf-8').trim().split('\n').map(l => JSON.parse(l));

  it('References carries the parent\'s References plus the parent\'s Message-ID, each once (G11)', async () => {
    request(sales({ inReplyTo: '<c@outside.example>', references: '<a@outside.example> <b@outside.example><c@outside.example>' }));
    await scanInbox(config);
    assert.match(received[0], /^In-Reply-To: <c@outside\.example>$/m);
    assert.match(received[0].replace(/\r?\n[ \t]+/g, ' '), /^References: <a@outside\.example> <b@outside\.example> <c@outside\.example>$/m);
  });

  it('a long chain keeps its root and the newest ids', async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `<r${i}@outside.example>`);
    request(sales({ inReplyTo: '<parent@outside.example>', references: ids.join(' ') }));
    await scanInbox(config);
    const refs = /^References: (.*)$/m.exec(received[0].replace(/\r?\n[ \t]+/g, ' '))![1].split(' ');
    assert.strictEqual(refs.length, MAX_REFERENCES);
    assert.strictEqual(refs[0], '<r0@outside.example>');
    assert.strictEqual(refs.at(-1), '<parent@outside.example>');
    assert.strictEqual(refs.at(-2), '<r39@outside.example>');
  });

  it('refuses references that are not Message-IDs, or hold a line break', () => {
    assert.match(checkReply(sales({ references: '<a@outside.example> hello' }) as never)!, /references must be Message-IDs/);
    assert.match(checkReply(sales({ references: '<a@outside.example>\r\nBcc: x@outside.example' }) as never)!, /line break or control character in references/);
    assert.match(checkReply(sales({ references: 7 }) as never)!, /references is not text/);
    assert.strictEqual(checkReply(sales({ references: '<a@outside.example>' }) as never), null);
  });

  it('the alias\'s from_name replaces the agent\'s fromName, and its signature is added to text and HTML (G13)', async () => {
    request({ from: 'careers@acme.example', fromName: 'Not Ana', to: OUTSIDE, subject: SUBJECT, body: `${BODY}\n\n`, html: '<html><body><p>Hi</p></body></html>' }, PEOPLE);
    await scanInbox(config);
    const raw = received[0];
    assert.match(raw, /^From: Ana from Acme <careers@acme\.example>$/m);
    assert.ok(!raw.includes('Not Ana'));
    const mail = await import('mailparser').then(m => m.simpleParser(raw));
    assert.strictEqual(mail.text, `${BODY}\n\n-- \nAna · AI team member, Acme\nacme.example\n`);
    assert.match(String(mail.html), /<p>Hi<\/p><p>-- <br>Ana · AI team member, Acme<br>acme\.example<\/p><\/body>/);
  });

  it('a body of whitespace does not stall the signature step', async () => {
    const { withSender } = await import('../outbound.js');
    const t = Date.now();
    const out = withSender({ from: 'a@acme.example', to: OUTSIDE, subject: 's', body: `a${' '.repeat(200_000)}a${' '.repeat(10)}` }, { fromName: null, signature: 'sig' });
    assert.ok(Date.now() - t < 1000, `${Date.now() - t} ms`);
    assert.ok(out.body.endsWith('a\n\n-- \nsig\n'));
  });

  it('an HTML signature is escaped', async () => {
    const { withSender } = await import('../outbound.js');
    const out = withSender({ from: 'a@acme.example', to: OUTSIDE, subject: 's', body: 'b', html: '<p>x</p>' }, { fromName: null, signature: '<script>alert(1)</script> & "q"' });
    assert.strictEqual(out.html, '<p>x</p><p>-- <br>&#60;script&#62;alert(1)&#60;/script&#62; &#38; &#34;q&#34;</p>');
    assert.strictEqual(out.fromName, undefined);
  });

  it('after a send, the Sent copy step runs once with the mailbox login, after the ledger, and /api/stats can read it (G12)', async () => {
    sentCopyAnswer = 'appended';
    request(sales({ cc: 'a@outside.example, b@outside.example', bcc: 'c@outside.example' }));
    await scanInbox(config);
    await sentCopiesIdle();
    assert.strictEqual(sentCopies.length, 1);
    assert.deepStrictEqual({ ...sentCopies[0], messageId: undefined }, { mailbox: 'acme-desk', user: 'desk@acme.example', messageId: undefined });
    assert.match(received[0], new RegExp(`^Message-ID: ${sentCopies[0].messageId}$`, 'm'));
    const [l] = ledger();
    assert.deepStrictEqual([l.mailbox, l.recipients, l.status], ['acme-desk', 4, 'sent']);
    assert.strictEqual(sentCopyOf(l.ampMessageId), 'appended');
    assertCleanLogs();
  });

  it('a failed Sent copy never fails the send', async () => {
    sentCopyAnswer = 'failed';
    request(sales());
    await scanInbox(config);
    await sentCopiesIdle();
    assert.match(lastConfirmation().subject, /^\[EMAIL-SENT\]/);
    assert.strictEqual(sentCopyOf(ledger()[0].ampMessageId), 'failed');
  });

  it('no Sent copy step for a send the server refused', async () => {
    rcptErrors = [{ code: 550, text: '5.1.1 no such user' }];
    request(sales());
    await scanInbox(config);
    assert.strictEqual(sentCopies.length, 0);
  });

  it('refuses the next send once the mailbox reached max_sends_per_day in 24 hours, with the reason (G14)', async () => {
    const hr = config.routing.imap!.mailboxes.find(m => m.name === 'acme-hr')!;
    hr.limits.maxSendsPerDay = 2;
    try {
      // A send from 25 hours ago and a failed one do not count; one from before 0.2.18 (no mailbox field) does
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(path.join(stateDir, 'sent-ledger.jsonl'), [
        { time: new Date(Date.now() - 25 * 3600_000).toISOString(), alias: 'people@acme.example', recipientDomain: 'x', transport: 'smtp', status: 'sent', mailbox: 'acme-hr' },
        { time: new Date().toISOString(), alias: 'people@acme.example', recipientDomain: 'x', transport: 'smtp', status: 'failed', mailbox: 'acme-hr' },
        { time: new Date().toISOString(), alias: 'people@acme.example', recipientDomain: 'x', transport: 'smtp', status: 'sent' },
      ].map(e => JSON.stringify(e) + '\n').join(''));
      request({ from: 'people@acme.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, PEOPLE);
      await scanInbox(config);
      assert.match(lastConfirmation().subject, /^\[EMAIL-SENT\]/);
      request({ from: 'people@acme.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, PEOPLE);
      await scanInbox(config);
      assert.strictEqual(received.length, 1);
      assert.match(lastConfirmation().subject, /^\[EMAIL-FAILED\]/);
      assert.match(lastConfirmation().message, /daily send limit reached: mailbox acme-hr sent 2 of its 2 mails in the last 24 hours/);
      // Another mailbox is not held by acme-hr's cap
      request(sales());
      await scanInbox(config);
      assert.strictEqual(received.length, 2);
      assertCleanLogs();
    } finally {
      hr.limits.maxSendsPerDay = null;
    }
  });
});
