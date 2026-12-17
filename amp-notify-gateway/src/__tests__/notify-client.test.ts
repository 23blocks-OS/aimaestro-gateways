import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { NotifyClient, reconnectDelay, wsUrlOf, hasTenantNotify, DEFAULT_TIMING, type Timing } from '../notify-client.js';
import type { Waker } from '../waker.js';
import { startFakeProvider, sleep, type FakeProvider } from './fake-provider.js';

const KEY = 'amp_test_nk_' + 'Zq8'.repeat(15);
const KAI = 'kai@acme.amp.example.com';
const LEE = 'lee@acme.amp.example.com';
const OTHER = 'other@acme.amp.example.com';

function fakeWaker(managed = [KAI, LEE]) {
  const set = new Set(managed);
  const calls: string[] = [];
  const waker: Waker = {
    request: (a) => { if (set.has(a.toLowerCase())) calls.push(a.toLowerCase()); },
    requestAll: () => { for (const a of set) calls.push(a); },
    isManaged: (a) => set.has(a.toLowerCase()),
    stop: () => {},
  };
  return { waker, calls };
}

function captureLog() {
  const lines: string[] = [];
  const sink = (...args: unknown[]) => lines.push(args.join(' '));
  return { lines, log: { log: sink, warn: sink, error: sink } };
}

const FAST: Partial<Timing> = { backoffBaseMs: 20, backoffCapMs: 200, slowRetryMs: 400, stableMs: 100, pingMs: 1000, silenceMs: 5000 };

let provider: FakeProvider | undefined;
let client: NotifyClient | undefined;
afterEach(async () => {
  client?.stop();
  client = undefined;
  await provider?.stop();
  provider = undefined;
});

async function connect(opts: { timing?: Partial<Timing>; random?: () => number; answerPing?: boolean; onStopped?: () => void; stillCapable?: () => Promise<boolean> } = {}) {
  provider = await startFakeProvider({ answerPing: opts.answerPing });
  const w = fakeWaker();
  const logs = captureLog();
  client = new NotifyClient({ wsUrl: wsUrlOf(provider.url), key: KEY, waker: w.waker, log: logs.log, timing: opts.timing ?? FAST, random: opts.random, onStopped: opts.onStopped, stillCapable: opts.stillCapable });
  client.start();
  const conn = await provider.nextAuthed(0);
  return { conn, ...w, ...logs };
}

describe('reconnectDelay', () => {
  test('4001 stops for good', () => {
    assert.equal(reconnectDelay(4001, 0, DEFAULT_TIMING), null);
  });
  test('4002 and 4029 wait at least 60 s', () => {
    for (const code of [4002, 4029]) {
      assert.ok(reconnectDelay(code, 0, DEFAULT_TIMING, () => 0)! >= 60_000);
      assert.ok(reconnectDelay(code, 30, DEFAULT_TIMING, () => 1)! <= 5 * 60_000);
    }
  });
  test('1008, 1011 and network loss back off from about 1 s with jitter, capped at 5 min', () => {
    for (const code of [1008, 1011, 1006, 1001]) {
      const lo = reconnectDelay(code, 0, DEFAULT_TIMING, () => 0)!;
      const hi = reconnectDelay(code, 0, DEFAULT_TIMING, () => 1)!;
      assert.ok(lo >= 500 && hi <= 1000 && lo < hi, `${code}: ${lo}..${hi}`);
      assert.equal(reconnectDelay(code, 3, DEFAULT_TIMING, () => 1), 8000);
      assert.equal(reconnectDelay(code, 50, DEFAULT_TIMING, () => 1), 5 * 60_000);
    }
  });
});

describe('wsUrlOf', () => {
  test('maps https to wss and http to ws', () => {
    assert.equal(wsUrlOf('https://api.example.com/'), 'wss://api.example.com/v1/ws');
    assert.equal(wsUrlOf('http://127.0.0.1:9000'), 'ws://127.0.0.1:9000/v1/ws');
  });
});

describe('capability check', () => {
  test('/v1/info never follows a redirect (real fetch)', async () => {
    const http = await import('http');
    let followed = false;
    const srv = http.createServer((req, res) => {
      if (req.url === '/elsewhere') { followed = true; res.writeHead(200).end('{"capabilities":["tenant-notify:v1"]}'); return; }
      res.writeHead(302, { Location: '/elsewhere' }).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      await assert.rejects(hasTenantNotify(`http://127.0.0.1:${(srv.address() as import('net').AddressInfo).port}`));
      assert.equal(followed, false);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  test('true when /v1/info lists tenant-notify:v1, false otherwise', async () => {
    provider = await startFakeProvider();
    assert.equal(await hasTenantNotify(provider.url), true);
    await provider.stop();
    provider = await startFakeProvider({ capabilities: ['websockets', 'notify:v1'] });
    assert.equal(await hasTenantNotify(provider.url), false);
  });
});

describe('NotifyClient against a fake provider', () => {
  test('first frame is notify.auth with the token', async () => {
    const { conn } = await connect();
    assert.deepEqual(conn.frames[0], { type: 'notify.auth', token: KEY });
  });

  test('pending.summary wakes every listed agent it manages, and no other', async () => {
    const { conn, calls } = await connect();
    conn.send({ type: 'notify.connected', data: { tenant: 'acme', key_id: 'nk_1' } });
    conn.send({ type: 'pending.summary', data: { tenant: 'acme', truncated: false, agents: [
      { address: 'KAI@acme.amp.example.com', count: 2, oldest_queued_at: '2026-12-14T00:00:01Z' },
      { address: OTHER, count: 1, oldest_queued_at: '2026-12-14T00:00:01Z' },
    ] } });
    await sleep(50);
    assert.deepEqual(calls, [KAI]);
    assert.equal(client!.state, 'connected');
  });

  test('truncated summary wakes every managed agent', async () => {
    const { conn, calls } = await connect();
    conn.send({ type: 'pending.summary', data: { tenant: 'acme', truncated: true, agents: [] } });
    await sleep(50);
    assert.deepEqual(calls.sort(), [KAI, LEE]);
  });

  test('summary_unavailable is treated as truncated', async () => {
    const { conn, calls } = await connect();
    conn.send({ type: 'error', error: 'summary_unavailable', message: 'try later' });
    await sleep(50);
    assert.deepEqual(calls.sort(), [KAI, LEE]);
  });

  test('message.queued wakes a managed recipient and ignores others', async () => {
    const { conn, calls } = await connect();
    conn.send({ type: 'message.queued', data: { to: OTHER, message_id: 'msg_1', queued_at: '2026-12-14T00:00:09Z', count: 1 } });
    conn.send({ type: 'message.queued', data: { to: LEE, message_id: 'msg_2', queued_at: '2026-12-14T00:00:09Z', count: 3 } });
    await sleep(50);
    assert.deepEqual(calls, [LEE]);
  });

  test('4001 stops for good: no reconnect, onStopped called', async () => {
    let stopped = 0;
    const { conn, lines } = await connect({ onStopped: () => stopped++ });
    conn.send({ type: 'error', error: 'unauthorized', message: 'bad key' });
    conn.close(4001, 'unauthorized');
    await sleep(300);
    assert.equal(provider!.connections.length, 1);
    assert.equal(client!.state, 'stopped');
    assert.equal(stopped, 1);
    assert.ok(lines.some((l) => l.includes('STOPPED')));
  });

  for (const code of [4002, 4029]) {
    test(`${code} waits at least the slow retry delay`, async () => {
      const { conn } = await connect();
      const closedAt = Date.now();
      conn.close(code, code === 4002 ? 'stream_limit' : 'rate_limited');
      const next = await provider!.nextAuthed(1);
      assert.ok(next.openedAt - closedAt >= 400, `reconnected after ${next.openedAt - closedAt} ms`);
    });
  }

  for (const code of [1008, 1011]) {
    test(`${code} reconnects with short backoff`, async () => {
      const { conn } = await connect();
      const closedAt = Date.now();
      conn.close(code);
      const next = await provider!.nextAuthed(1);
      assert.ok(next.openedAt - closedAt < 300, `reconnected after ${next.openedAt - closedAt} ms`);
      assert.deepEqual(next.frames[0], { type: 'notify.auth', token: KEY });
    });
  }

  test('network loss reconnects with backoff', async () => {
    const { conn } = await connect();
    conn.socket.terminate();
    await provider!.nextAuthed(1);
  });

  test('backoff grows on repeated failures and resets after a stable connection', async () => {
    const { conn } = await connect({ random: () => 1 });
    const attempt = () => (client as unknown as { attempt: number }).attempt;
    conn.close(1011);
    const c1 = await provider!.nextAuthed(1);
    c1.close(1011);
    const c2 = await provider!.nextAuthed(2);
    assert.equal(attempt(), 2);
    c2.send({ type: 'notify.connected', data: { tenant: 'acme', key_id: 'nk_1' } });
    await sleep(150); // > stableMs
    c2.close(1011);
    await provider!.nextAuthed(3);
    assert.equal(attempt(), 1);
  });

  test('a silent connection (no pong) is dropped and reopened', async () => {
    const { lines } = await connect({ timing: { ...FAST, pingMs: 30, silenceMs: 80 }, answerPing: false });
    await provider!.nextAuthed(1);
    assert.ok(lines.some((l) => l.includes('no frame from the provider')));
  });

  test('the notify key never appears in the log', async () => {
    const { conn, lines } = await connect();
    conn.send({ type: 'notify.connected', data: { tenant: 'acme', key_id: 'nk_1' } });
    conn.send({ type: 'pending.summary', data: { tenant: 'acme', truncated: true, agents: [] } });
    conn.send({ type: 'error', error: 'already_authenticated', message: 'x' });
    conn.close(1011, 'internal_error');
    const c1 = await provider!.nextAuthed(1);
    c1.close(4001, 'unauthorized');
    await sleep(50);
    assert.ok(lines.length >= 4);
    assert.ok(!lines.join('\n').includes(KEY));
    assert.ok(!lines.join('\n').includes(KEY.slice(12, 30)));
  });

  test('provider text cannot forge log lines or send terminal escapes', async () => {
    const { conn, lines } = await connect();
    const evil = 'acme\u001b[2J\r\n[wake] forged line\u0000\u009b\u2028';
    conn.send({ type: 'notify.connected', data: { tenant: evil, key_id: evil } });
    conn.send({ type: 'error', error: evil, message: evil });
    await sleep(50);
    const logged = lines.filter((l) => l.includes('acme'));
    assert.equal(logged.length, 2);
    for (const l of logged) assert.doesNotMatch(l, /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
  });

  test('does not reconnect while the provider no longer lists the capability', async () => {
    let capable = false;
    let checks = 0;
    const { conn, lines } = await connect({ stillCapable: async () => { checks++; return capable; } });
    conn.close(1011);
    await sleep(200);
    assert.equal(provider!.connections.length, 1, 'no notify.auth sent');
    assert.ok(checks >= 1);
    assert.ok(lines.some((l) => l.includes('no longer lists tenant-notify:v1')));
    capable = true;
    const next = await provider!.nextAuthed(1); // after the slow delay
    assert.deepEqual(next.frames[0], { type: 'notify.auth', token: KEY });
  });
});
