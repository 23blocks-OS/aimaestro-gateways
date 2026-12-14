import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createWaker, type WakeTarget } from '../waker.js';
import { sleep } from './fake-provider.js';

const KAI = 'kai@acme.amp.example.com';
const LEE = 'lee@acme.amp.example.com';

function setup(intervalMs = 100, answer: () => Response = () => new Response('{"success":true}', { status: 200 })) {
  const calls: Array<{ url: string; init: RequestInit; at: number }> = [];
  const lines: string[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init, at: Date.now() });
    return answer();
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
  test('POSTs an empty body to /api/agents/{id}/wake', async () => {
    const { waker, calls } = setup();
    waker.request('KAI@acme.amp.example.com');
    await sleep(10);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://maestro.example.com:23000/api/agents/agent%2F1/wake');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.body, '{}');
    assert.equal((calls[0].init.headers as Record<string, string>).Authorization, undefined);
    waker.stop();
  });

  test('sends the access token only when set', async () => {
    const { waker, calls } = setup();
    waker.request(LEE);
    await sleep(10);
    assert.equal(calls[0].url, 'http://maestro.example.com:23000/api/agents/agent-2/wake');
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
    assert.equal(missing.calls.length, 1);
    missing.waker.stop();
  });

  test('logs an already running agent as a no-op', async () => {
    const { waker, lines } = setup(100, () => new Response('{"success":true,"woken":true,"alreadyRunning":true}', { status: 200 }));
    waker.request(KAI);
    await sleep(20);
    assert.ok(lines.some((l) => l.includes('already running, nothing to do')));
    waker.stop();
  });
});
