import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanPending, outboundSource, loadProcessed, outboundStatus } from '../outbound.js';
import { parseRouting } from '../mail-config.js';
import type { GatewayConfig } from '../types.js';

// Neutral fixtures: company Acme. A fake AI Maestro pending queue (standard AMP pickup) behind fetch.
const KEY = 'CANARY-AMP-KEY-42';
const SUBJECT = 'CANARY-SUBJ invoice 17';
const FINANCE = 'acme-finance@acme.aimaestro.local';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'email-pending-'));
const stateDir = path.join(tmp, 'state');
const config = {
  amp: { apiKey: KEY, agentAddress: 'email-bot@acme.aimaestro.local', maestroUrl: 'http://maestro.test/', defaultAgent: '', tenant: 'acme', inboxDir: '' },
  mandrill: { apiKey: 'md-test', webhookKeys: {} },
  routing: parseRouting({ routes: { 'billing@acme-mail.example': { agent: 'acme-finance' } } }),
  mailboxCredentials: {},
  outbound: { pollIntervalMs: 30000 },
  stateDir,
} as unknown as GatewayConfig;

interface Queued { id: string; envelope: Record<string, unknown>; payload: Record<string, unknown>; [k: string]: unknown }
let queue: Queued[] = [];
let events: string[] = [];
let ackFails = 0;
let pendingStatus = 200;
let pendingBody: string | null = null;
let pendingHeaders: Record<string, string> = {};
let ackedCount: number | null = null;
let authSeen: string[] = [];
let logs: string[] = [];
const realFetch = globalThis.fetch;
const realConsole = { log: console.log, warn: console.warn, error: console.error };

function enqueue(id: string, payload: Record<string, unknown>, subject = '[EMAIL-REPLY] x', from = FINANCE, extra: Record<string, unknown> = { verification: { state: 'verified' } }): void {
  queue.push({ id, envelope: { version: '1', id, from, to: 'email-bot@acme.aimaestro.local', subject, priority: 'normal', timestamp: '' }, payload, ...extra });
}
function reply(id: string): void {
  enqueue(id, { type: 'emailReply', message: 'send', context: { emailReply: { from: 'billing@acme-mail.example', to: 'buyer@outside.example', subject: SUBJECT, body: 'b' } } });
}
const sends = () => events.filter(e => e === 'mandrill').length;

before(() => {
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/api/v1/messages/pending')) {
      authSeen.push(String((init?.headers as Record<string, string>)?.Authorization));
      if (u.endsWith('/pending/ack')) {
        events.push('ack');
        if (ackFails > 0) { ackFails--; return new Response('{}', { status: 500 }); }
        const ids: string[] = JSON.parse(String(init?.body)).ids;
        queue = queue.filter(m => !ids.includes(m.id));
        return new Response(JSON.stringify({ acknowledged: ackedCount ?? ids.length }));
      }
      if (pendingStatus !== 200) return new Response('{}', { status: pendingStatus });
      if (pendingBody !== null) return new Response(pendingBody, { headers: pendingHeaders });
      const limit = Number(new URL(u).searchParams.get('limit'));
      return new Response(JSON.stringify({ messages: queue.slice(0, limit), count: Math.min(limit, queue.length), remaining: Math.max(0, queue.length - limit) }));
    }
    if (u.endsWith('/api/v1/route')) { events.push(`route:${JSON.parse(String(init?.body)).subject}`); return new Response('{}'); }
    if (u.includes('mandrillapp.com')) { events.push('mandrill'); return new Response(JSON.stringify([{ email: 'x', status: 'sent', _id: 'm1' }])); }
    if (u.includes('/api/agents/email-index')) return new Response('', { status: 404 });
    throw new Error(`unexpected fetch ${u}`);
  }) as typeof fetch;
  for (const level of ['log', 'warn', 'error'] as const) console[level] = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
});

after(() => {
  Object.assign(console, realConsole);
  globalThis.fetch = realFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  queue = []; events = []; ackFails = 0; pendingStatus = 200; authSeen = []; logs = [];
  pendingBody = null; pendingHeaders = {}; ackedCount = null;
});

describe('OUTBOUND_SOURCE=amp-pending', () => {
  it('sends a queued request once, answers, and acknowledges it only after', async () => {
    reply('m-1');
    await scanPending(config, 4242);
    assert.strictEqual(outboundStatus().lastReadOkAt, 4242, 'a good read of the queue is what monitoring sees (spec 3.13)');
    assert.deepStrictEqual(events, ['mandrill', `route:[EMAIL-SENT] ${SUBJECT}`, 'ack']);
    assert.strictEqual(queue.length, 0);
    assert.ok(authSeen.every(a => a === `Bearer ${KEY}`));
    assert.ok(!logs.join('\n').includes(KEY), 'the AMP key is never logged');
  });

  it('a crash before the ack (the ack fails) does not send the request twice', async () => {
    reply('m-1');
    ackFails = 1;
    await scanPending(config);
    assert.strictEqual(queue.length, 1, 'still queued at AI Maestro');
    await scanPending(config);
    assert.strictEqual(sends(), 1);
    assert.strictEqual(queue.length, 0);
    assert.strictEqual(events.filter(e => e.startsWith('route:')).length, 1, 'answered once');
  });

  it('a request cut off mid-send is answered [EMAIL-FAILED], not sent again', async () => {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'outbound-processed.json'), JSON.stringify({ 'm-1': { state: 'started', at: Date.now() } }));
    reply('m-1');
    await scanPending(config);
    assert.strictEqual(sends(), 0);
    assert.ok(events.includes(`route:[EMAIL-FAILED] ${SUBJECT}`));
    assert.strictEqual(queue.length, 0);
  });

  it('a request queued for an SMTP retry before a crash is left to the retry, not answered [EMAIL-FAILED]', async () => {
    const { createHash } = await import('node:crypto');
    const name = `pending-${createHash('sha256').update('m-1').digest('hex').slice(0, 32)}.json`;
    fs.mkdirSync(path.join(stateDir, 'outbound-retry'), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'outbound-retry', name), JSON.stringify({ attempt: 2, nextAt: Date.now() + 3_600_000, messageId: '<x@acme-mail.example>', msg: {} }));
    fs.writeFileSync(path.join(stateDir, 'outbound-processed.json'), JSON.stringify({ 'm-1': { state: 'started', at: Date.now() } }));
    reply('m-1');
    await scanPending(config);
    assert.deepStrictEqual(events, ['ack']);
  });

  it('the same id twice in one page is sent once', async () => {
    reply('m-1');
    reply('m-1');
    await scanPending(config);
    assert.strictEqual(sends(), 1);
  });

  it('an answer of the wrong shape, unreadable or too large takes nothing', async () => {
    reply('m-1');
    const full = JSON.stringify({ messages: queue, remaining: 0 });
    for (const [body, headers] of [['null', {}], ['{nope', {}], [full, { 'content-length': String(65 * 1024 * 1024) }]] as const) {
      pendingBody = body;
      pendingHeaders = headers as Record<string, string>;
      await scanPending(config, 777);
    }
    assert.notStrictEqual(outboundStatus().lastReadOkAt, 777, 'a bad answer is not a good read');
    assert.deepStrictEqual(events, []);
    assert.strictEqual(queue.length, 1);
    assert.ok(logs.some(l => l.includes('unexpected answer')));
    assert.ok(logs.some(l => l.includes('unreadable answer')));
  });

  it('a short acknowledged count is logged', async () => {
    reply('m-1');
    ackedCount = 0;
    await scanPending(config);
    assert.ok(logs.some(l => l.includes('acknowledged 0 of 1')));
    assert.strictEqual(sends(), 1);
  });

  it('acknowledges a message that is not an email request without sending anything', async () => {
    enqueue('n-1', { type: 'notification', message: 'hello' }, 'hello');
    await scanPending(config);
    assert.deepStrictEqual(events, ['ack']);
  });

  it('reads every page the queue has', async () => {
    for (let i = 0; i < 23; i++) reply(`m-${i}`);
    await scanPending(config);
    assert.strictEqual(sends(), 23);
    assert.strictEqual(queue.length, 0);
  });

  it('an unreadable ledger stops the reader instead of starting empty; a good .bak is used', async () => {
    fs.mkdirSync(stateDir, { recursive: true });
    const file = path.join(stateDir, 'outbound-processed.json');
    fs.writeFileSync(file, '{broken');
    reply('m-1');
    await scanPending(config);
    assert.deepStrictEqual(events, [], 'nothing read, nothing sent');
    assert.ok(logs.some(l => l.includes('Pending queue not read')));

    fs.writeFileSync(`${file}.bak`, JSON.stringify({ 'm-1': { state: 'done', at: Date.now() } }));
    assert.strictEqual(loadProcessed(config)['m-1'].state, 'done');
    await scanPending(config);
    assert.strictEqual(sends(), 0, 'the .bak says it was done');
    assert.strictEqual(queue.length, 0);
  });

  it('a refused pull logs the status only and takes nothing', async () => {
    pendingStatus = 401;
    reply('m-1');
    await scanPending(config);
    assert.strictEqual(sends(), 0);
    assert.ok(logs.some(l => l.includes('Pending queue: HTTP 401')));
    assert.ok(!logs.join('\n').includes(KEY));
  });

  it('a request whose sender AI Maestro did not verify is never sent nor answered, and is acknowledged', async () => {
    const payload = { type: 'emailReply', message: 'send', context: { emailReply: { from: 'billing@acme-mail.example', to: 'buyer@outside.example', subject: SUBJECT, body: 'b' } } };
    enqueue('u-1', payload, '[EMAIL-REPLY] x', FINANCE, {});
    enqueue('u-2', payload, '[EMAIL-REPLY] x', FINANCE, { verification: { state: 'unverified', reason: 'no_signature' } });
    enqueue('u-3', payload, '[EMAIL-REPLY] x', FINANCE, { verification: { state: 'bad' } });
    await scanPending(config, 4242);
    assert.deepStrictEqual(events, ['ack']);
    assert.strictEqual(queue.length, 0);
    assert.ok(logs.some((l) => l.includes('did not verify')));
  });

  it('a request that waited more than 24 hours is answered [EMAIL-FAILED], not sent', async () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const payload = { type: 'emailReply', message: 'send', context: { emailReply: { from: 'billing@acme-mail.example', to: 'buyer@outside.example', subject: SUBJECT, body: 'b' } } };
    enqueue('old-1', payload, '[EMAIL-REPLY] x', FINANCE, { verification: { state: 'verified' }, queued_at: '2026-12-13T11:00:00Z' });
    enqueue('new-1', payload, '[EMAIL-REPLY] x', FINANCE, { verification: { state: 'verified' }, queued_at: '2026-12-14T11:00:00Z' });
    await scanPending(config, now);
    assert.deepStrictEqual(events, [`route:[EMAIL-FAILED] ${SUBJECT}`, 'mandrill', `route:[EMAIL-SENT] ${SUBJECT}`, 'ack']);
  });

  it('parses OUTBOUND_SOURCE: files by default, anything unknown is refused', () => {
    assert.strictEqual(outboundSource(''), 'files');
    assert.strictEqual(outboundSource('AMP-Pending'), 'amp-pending');
    assert.strictEqual(outboundSource('imap'), null);
  });
});
