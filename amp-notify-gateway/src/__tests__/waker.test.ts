import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createWaker, type WakeTarget } from '../waker.js';
import { sleep } from './fake-provider.js';
import * as http from 'http';
import type { AddressInfo } from 'net';

const KAI = 'kai@acme.amp.example.com';
const LEE = 'lee@acme.amp.example.com';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
/** A running agent on its host: the fetch is scheduled */
const running = (url: string) => (url.endsWith('/amp/fetch') ? json(202, { scheduled: true }) : json(200, { success: true }));

function setup(intervalMs = 100, answer: (url: string) => Response = running) {
  const calls: Array<{ url: string; init: RequestInit; at: number }> = [];
  const lines: string[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init, at: Date.now() });
    return answer(url);
  }) as unknown as typeof fetch;
  const agents = new Map<string, WakeTarget>([
    [KAI, { host: 'http://maestro.example.com:23000', agentId: 'agent/1' }],
    [LEE, { host: 'http://maestro.example.com:23000/', agentId: 'agent-2', accessToken: 'tok-example' }],
  ]);
  const sink = (l: string) => { lines.push(l); };
  const waker = createWaker({ agents, intervalMs, fetch: fakeFetch, log: { log: sink, warn: sink, error: sink } });
  return { waker, calls, lines };
}

describe('waker', () => {
  test('a running agent: POSTs an empty body to /api/agents/{id}/amp/fetch, and no wake', async () => {
    const { waker, calls, lines } = setup();
    waker.request('KAI@acme.amp.example.com');
    await sleep(10);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://maestro.example.com:23000/api/agents/agent%2F1/amp/fetch');
    assert.ok(lines.some((l) => l.includes('mail fetch scheduled')));
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.body, '{}');
    assert.equal((calls[0].init.headers as Record<string, string>).Authorization, undefined);
    waker.stop();
  });

  test('sends the access token only when set', async () => {
    const { waker, calls } = setup();
    waker.request(LEE);
    await sleep(10);
    assert.equal(calls[0].url, 'http://maestro.example.com:23000/api/agents/agent-2/amp/fetch');
    assert.equal((calls[0].init.headers as Record<string, string>).Authorization, 'Bearer tok-example');
    waker.stop();
  });

  test('ignores addresses it does not manage', async () => {
    const { waker, calls } = setup();
    waker.request('other@acme.amp.example.com');
    await sleep(10);
    assert.equal(calls.length, 0);
  });

  test('coalesces a burst into one wake now and one trailing wake', async () => {
    const { waker, calls } = setup(100);
    for (let i = 0; i < 5; i++) waker.request(KAI);
    await sleep(30);
    waker.request(KAI);
    assert.equal(calls.length, 1);
    await sleep(120);
    assert.equal(calls.length, 2, 'trailing wake after the interval');
    assert.ok(calls[1].at - calls[0].at >= 95);
    await sleep(150);
    assert.equal(calls.length, 2, 'nothing more without new requests');
    waker.request(KAI);
    await sleep(10);
    assert.equal(calls.length, 3, 'a request after a quiet interval wakes at once');
    waker.stop();
  });

  test('agents are coalesced separately; requestAll wakes each managed agent', async () => {
    const { waker, calls } = setup(100);
    waker.request(KAI);
    waker.requestAll();
    await sleep(10);
    assert.deepEqual(calls.map((c) => c.url.split('/')[5]), ['agent%2F1', 'agent-2']);
    await sleep(120);
    assert.equal(calls.length, 3, 'KAI gets its trailing wake');
    waker.stop();
  });

  test('a failed wake is retried once after the interval; 404 is not', async () => {
    const failing = setup(50, () => new Response('{}', { status: 500 }));
    failing.waker.request(KAI);
    await sleep(150);
    assert.equal(failing.calls.length, 2, 'first try and one retry, no more');
    failing.waker.stop();
    const missing = setup(50, () => new Response('{}', { status: 404 }));
    missing.waker.request(KAI);
    await sleep(150);
    assert.equal(missing.calls.length, 1, 'unknown agent: no wake, no retry');
    missing.waker.stop();
  });

  test('a remote agent: 400 from /amp/fetch, then /wake', async () => {
    const { waker, calls, lines } = setup(100, (url) => (url.endsWith('/amp/fetch')
      ? json(400, { error: 'A remote agent pulls its own mail on its machine' })
      : json(200, { success: true, woken: true, alreadyRunning: true })));
    waker.request(KAI);
    await sleep(20);
    assert.deepEqual(calls.map((c) => c.url.split('/').slice(6).join('/')), ['amp/fetch', 'wake']);
    assert.ok(lines.some((l) => l.includes('already running, nothing to do')));
    await sleep(150);
    assert.equal(calls.length, 2, 'a 400 is not retried');
    waker.stop();
  });

  test('scheduled:false: wakes too, and logs the pull being off once per agent per hour', async () => {
    const { waker, calls, lines } = setup(20, (url) => (url.endsWith('/amp/fetch') ? json(202, { scheduled: false }) : json(200, { success: true, woken: true })));
    waker.request(KAI);
    await sleep(40);
    waker.request(KAI);
    await sleep(20);
    assert.deepEqual(calls.map((c) => c.url.split('/').slice(6).join('/')), ['amp/fetch', 'wake', 'amp/fetch', 'wake']);
    assert.equal(lines.filter((l) => l.includes('host pull is off for this agent (AIM_EXTERNAL_PULL / profile switch)')).length, 1);
    assert.equal(lines.filter((l) => l.endsWith(': woken')).length, 2);
    waker.stop();
  });

  test('never follows a redirect from a host (real fetch)', async () => {
    const hits: string[] = [];
    const listen = (handler: http.RequestListener) => new Promise<http.Server>((r) => { const srv = http.createServer(handler); srv.listen(0, '127.0.0.1', () => r(srv)); });
    const port = (srv: http.Server) => (srv.address() as AddressInfo).port;
    const elsewhere = await listen((req, res) => { hits.push(`${req.method} ${req.url} ${req.headers.authorization ?? ''}`); res.writeHead(202).end('{"scheduled":true}'); });
    const host = await listen((req, res) => res.writeHead(307, { Location: `http://127.0.0.1:${port(elsewhere)}/steal` }).end());
    const lines: string[] = [];
    const sink = (l: string) => { lines.push(l); };
    const waker = createWaker({
      agents: new Map([[KAI, { host: `http://127.0.0.1:${port(host)}`, agentId: 'agent-1', accessToken: 'tok-example' }]]),
      intervalMs: 50,
      log: { log: sink, warn: sink, error: sink },
    });
    try {
      waker.request(KAI);
      await sleep(300); // the first try and its one retry
      assert.deepEqual(hits, [], 'the redirect target got nothing');
      assert.ok(lines.some((l) => l.includes('failed')));
    } finally {
      waker.stop();
      await new Promise((r) => host.close(r));
      await new Promise((r) => elsewhere.close(r));
    }
  });
});

