import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { SMTPServer } from 'smtp-server';
import { scanInbox, checkReply, isAgent, hideAddresses, OUTBOUND_LIMITS, RETRY_DELAYS_MS } from '../outbound.js';
import { setTransportFactoryForTests, sendViaSmtp, smtpMode, transportOptions, buildMail, SmtpSendError, isTransient } from '../smtp.js';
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
const routingFile = path.join(tmp, 'routing.yaml');
const credentialsFile = path.join(tmp, 'credentials.yaml');

const config = {
  amp: { apiKey: 'k', agentAddress: 'email-bot@acme.aimaestro.local', maestroUrl: 'http://maestro.test', defaultAgent: '', tenant: 'acme', inboxDir },
  mandrill: { apiKey: 'md-test', webhookKeys: {} },
  routing: { routes: { 'billing@acme.example': { agent: 'acme-finance' } }, defaults: { acme: { agent: 'acme-desk' } } },
  outbound: { pollIntervalMs: 30000 },
} as unknown as GatewayConfig;

function writeRouting(): void {
  fs.writeFileSync(routingFile, `
routes:
  "billing@acme.example": { agent: acme-finance }
imap:
  mailboxes:
    acme-desk:
      tenant: acme
      smtp: { host: 127.0.0.1, port: ${port} }
      credential: acme-desk-login
      live_aliases:
        - { alias: Sales@Acme.Example, from_uid: 100 }
        - { alias: rolled-back@acme.example, from_uid: 100, until_uid: 200 }
    other-desk:
      tenant: acme
      smtp: { host: 127.0.0.1, port: ${port} }
      credential: other-desk-login
      live_aliases: [{ alias: nocred@acme.example, from_uid: 1 }]
    imap-only: { tenant: acme }
  outbound:
    send_as:
      "sales@acme.example": { mailbox: acme-desk, agents: [acme-sales] }
      "notlive@acme.example": { mailbox: acme-desk, agents: [acme-sales] }
      "rolled-back@acme.example": { mailbox: acme-desk, agents: [acme-sales] }
      "nocred@acme.example": { mailbox: other-desk, agents: [acme-sales] }
      "nosmtp@acme.example": { mailbox: imap-only, agents: [acme-sales] }
`);
}

let n = 0;
function request(reply: Record<string, unknown>, sender = SALES): string {
  const dir = path.join(inboxDir, sender.replace(/[@.]/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `msg-${++n}.json`);
  fs.writeFileSync(file, JSON.stringify({
    envelope: { version: '1', id: `amp-${n}`, from: sender, to: 'email-bot', subject: '[EMAIL-REPLY] x', priority: 'normal', timestamp: '' },
    payload: { type: 'emailReply', message: 'send', context: { emailReply: reply } },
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
      if (auth.username === 'desk@acme.example' && auth.password === PASS) return cb(null, { user: auth.username });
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

  process.env.ROUTING_FILE = routingFile;
  process.env.CREDENTIALS_FILE = credentialsFile;
  process.env.STATE_DIR = stateDir;
  writeRouting();

  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/api/v1/route')) { routed.push(JSON.parse(String(init?.body))); return new Response('{}'); }
    if (u.includes('mandrillapp.com')) { mandrill.push(JSON.parse(String(init?.body))); return mandrillReply(); }
    if (u.includes('/api/agents/email-index')) {
      return new Response(JSON.stringify({
        'desk@acme.example': { agentId: 'a1', agentName: 'acme-desk', displayName: 'Desk', primary: true },
        'ops@acme.example': { agentId: 'a2', agentName: 'ops', address: 'acme-ops@acme.aimaestro.local', displayName: 'Ops', primary: true },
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
  await new Promise<void>(r => smtp.close(() => r()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(inboxDir, { recursive: true, force: true });
  fs.writeFileSync(credentialsFile, `mandrill: { api_key: md-test }\nmailboxes:\n  acme-desk-login: { username: desk@acme.example, app_password: ${PASS} }\n`);
  process.env.MAIL_SMTP_MODE = 'live';
  setTransportFactoryForTests(o => nodemailer.createTransport({ ...o, tls: { ...o.tls, ca: cert } }));
  connections = 0; received = []; rcptErrors = []; routed = []; mandrill = []; logs = [];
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

    let t = t0;
    for (const delay of RETRY_DELAYS_MS) {
      t += delay;
      await scanInbox(config, t);
      if (retryFiles().length) {
        const rec = JSON.parse(fs.readFileSync(path.join(stateDir, 'outbound-retry', retryFiles()[0]), 'utf-8'));
        assert.strictEqual(rec.messageId, first.messageId);
      }
    }
    assert.strictEqual(connections, 4);
    assert.deepStrictEqual(retryFiles(), []);
    assert.strictEqual(routed.length, 1);
    assert.match(lastConfirmation().subject, /^\[EMAIL-FAILED\]/);
    assert.match(lastConfirmation().message, /try later/);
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

  it('a broken credentials file fails the send and its text (with the password) goes nowhere', async () => {
    fs.writeFileSync(credentialsFile, `mailboxes:\n  acme-desk-login: { username: desk@acme.example, app_password: ${PASS} ] }\n`);
    request(sales());
    await scanInbox(config);
    assert.match(lastConfirmation().message, /credentials file is unreadable/);
    assert.ok(!JSON.stringify(routed).includes(PASS));
    assert.strictEqual(connections, 0);
    assertCleanLogs();
  });

  it('a refused login fails at once and the password is in no log or answer', async () => {
    fs.writeFileSync(credentialsFile, `mailboxes:\n  acme-desk-login: { username: desk@acme.example, app_password: wrong-${PASS} }\n`);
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

  it('a mailbox without smtp cannot send', async () => {
    request(sales({ from: 'nosmtp@acme.example' }));
    await scanInbox(config);
    assert.match(lastConfirmation().message, /mailbox imap-only is not configured for SMTP/);
    assert.strictEqual(connections, 0);
  });

  it('a mailbox with no credential fails the send, not the gateway', async () => {
    request(sales({ from: 'nocred@acme.example' }));
    await scanInbox(config);
    assert.match(lastConfirmation().message, /no credential for mailbox other-desk/);
    assert.strictEqual(connections, 0);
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

  it('off (the default) sends a send-as alias through Mandrill as before', async () => {
    delete process.env.MAIL_SMTP_MODE;
    request(sales());
    await scanInbox(config);
    assert.strictEqual(connections, 0);
    assert.strictEqual(mandrill.length, 1);
    assert.strictEqual(mandrill[0].message.from_email, 'sales@acme.example');
    assert.match(lastConfirmation().subject, /^\[EMAIL-SENT\]/);
  });

  it('parses MAIL_SMTP_MODE, anything unknown is off', () => {
    assert.strictEqual(smtpMode(''), 'off');
    assert.strictEqual(smtpMode('LIVE'), 'live');
    assert.strictEqual(smtpMode('shadow'), 'shadow');
    assert.strictEqual(smtpMode('yes'), 'off');
  });
});

describe('Mandrill outbound', () => {
  it('sends from an address routed to the requesting agent', async () => {
    request({ from: 'billing@acme.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-finance@acme.aimaestro.local');
    await scanInbox(config);
    assert.strictEqual(mandrill.length, 1);
    assert.match(lastConfirmation().subject, /^\[EMAIL-SENT\]/);
    assertCleanLogs();
  });

  it('refuses an address routed to another agent, or only covered by the tenant default', async () => {
    for (const from of ['billing@acme.example', 'anything@acme.example']) {
      request({ from, to: OUTSIDE, subject: SUBJECT, body: BODY });
      await scanInbox(config);
      assert.match(lastConfirmation().message, new RegExp(`not allowed to send as ${from}`));
    }
    assert.strictEqual(mandrill.length, 0);
  });

  it('without Mandrill, a from that is not a send-as alias is refused', async () => {
    const noMandrill = { ...config, mandrill: { apiKey: '', webhookKeys: {} } } as GatewayConfig;
    request({ from: 'billing@acme.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-finance@acme.aimaestro.local');
    await scanInbox(noMandrill);
    assert.match(lastConfirmation().message, /Mandrill is not configured/);
    assert.strictEqual(mandrill.length, 0);
  });

  it('a send that throws answers [EMAIL-FAILED] and removes the request', async () => {
    mandrillReply = async () => { throw new Error('connect ECONNREFUSED'); };
    const file = request({ from: 'billing@acme.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-finance@acme.aimaestro.local');
    await scanInbox(config);
    assert.match(lastConfirmation().subject, /^\[EMAIL-FAILED\]/);
    assert.match(lastConfirmation().message, /ECONNREFUSED/);
    assert.ok(!fs.existsSync(file));
  });

  it('a routes key written in mixed case still gives its agent the address', async () => {
    const mixed = { ...config, routing: { ...config.routing, routes: { 'Billing@Acme.Example': { agent: 'acme-finance' } } } } as GatewayConfig;
    request({ from: 'billing@acme.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-finance@acme.aimaestro.local');
    await scanInbox(mixed);
    assert.strictEqual(mandrill.length, 1);
  });

  it('the AI Maestro email index decides who owns an address, by name or by full address', async () => {
    request({ from: 'desk@acme.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-desk@acme.aimaestro.local');
    request({ from: 'ops@acme.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-ops@acme.aimaestro.local');
    await scanInbox(config);
    assert.strictEqual(mandrill.length, 2);
    request({ from: 'desk@acme.example', to: OUTSIDE, subject: SUBJECT, body: BODY }, 'acme-finance@acme.aimaestro.local');
    await scanInbox(config);
    assert.strictEqual(mandrill.length, 2);
    assert.match(lastConfirmation().message, /not allowed to send as desk@acme\.example/);
  });

  it('an incomplete request answers [EMAIL-FAILED] instead of vanishing', async () => {
    request({ from: 'billing@acme.example', to: 'buyer@example.com' }, 'acme-finance@acme.aimaestro.local');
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
      request({ from: 'billing@acme.example', to: OUTSIDE, subject: SUBJECT, body: BODY, ...extra }, 'acme-finance@acme.aimaestro.local');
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

  it('isAgent: bare names match only local AMP addresses of the tenant', () => {
    assert.ok(isAgent('acme-sales@acme.aimaestro.local', 'acme-sales', 'acme'));
    assert.ok(isAgent('acme-sales@local', 'acme-sales', 'acme'));
    assert.ok(!isAgent('acme-sales@other.aimaestro.local', 'acme-sales', 'acme'));
    assert.ok(!isAgent('acme-sales-2@acme.aimaestro.local', 'acme-sales', 'acme'));
    assert.ok(isAgent('ops@acme.aimaestro.local', 'ops@acme.aimaestro.local', 'acme'));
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

  it('an agent cannot turn an attachment into a file read', () => {
    const mail = buildMail({ alias: 'sales@acme.example', to: 'b@example.com', subject: 's', body: 'b',
      attachments: [{ name: 'x', type: 't', content: 'AAAA', path: '/etc/passwd' } as never] }, '<t@acme.example>');
    assert.deepStrictEqual(Object.keys(mail.attachments[0]).sort(), ['content', 'contentType', 'encoding', 'filename']);
    assert.strictEqual(mail.disableFileAccess, true);
    assert.strictEqual(mail.disableUrlAccess, true);
  });
});
