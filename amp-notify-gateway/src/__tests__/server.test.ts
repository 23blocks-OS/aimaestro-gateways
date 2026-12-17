/** The gateway as a process: start checks, a wake end to end, 4001, and the key never in its output. */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { fileURLToPath } from 'url';
import { startFakeProvider, sleep } from './fake-provider.js';

const KEY = 'amp_test_nk_' + 'Wv3'.repeat(15);
const GATEWAY_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function startGateway(env: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: GATEWAY_DIR,
    env: { PATH: process.env.PATH ?? '', ...env },
  });
  const out = { text: '' };
  child.stdout.on('data', (d) => (out.text += d));
  child.stderr.on('data', (d) => (out.text += d));
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  return { child, out, exited };
}

async function until(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(20);
  }
}

function agentsFile(host: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-notify-'));
  const file = path.join(dir, 'agents.json');
  fs.writeFileSync(file, JSON.stringify({
    'kai@acme.amp.example.com': { host, agentId: 'agent-kai', accessToken: 'tok-example' },
    'lee@acme.amp.example.com': { host, agentId: 'agent-lee' },
  }), { mode: 0o600 });
  return file;
}

describe('gateway process', () => {
  test('exits non-zero when the provider does not offer tenant-notify:v1', async () => {
    const provider = await startFakeProvider({ capabilities: ['websockets'] });
    const gw = startGateway({ AMP_PROVIDER_URL: provider.url, AMP_NOTIFY_KEY: KEY, NOTIFY_AGENTS_FILE: agentsFile('http://127.0.0.1:1') });
    const code = await gw.exited;
    await provider.stop();
    assert.notEqual(code, 0);
    assert.match(gw.out.text, /does not list tenant-notify:v1/);
    assert.equal(provider.connections.length, 0, 'never sends notify.auth to such a provider');
    assert.ok(!gw.out.text.includes(KEY));
  });

  test('refuses a key that is not a notify key, without printing it', async () => {
    const agentKey = 'amp_live_sk_' + 'Qp7'.repeat(15);
    const gw = startGateway({ AMP_PROVIDER_URL: 'http://127.0.0.1:1', AMP_NOTIFY_KEY: agentKey, NOTIFY_AGENTS_FILE: agentsFile('http://127.0.0.1:1') });
    assert.equal(await gw.exited, 1);
    assert.match(gw.out.text, /does not look like a notify key/);
    assert.ok(!gw.out.text.includes(agentKey));
  });

  test('wakes through AI Maestro, stays alive after 4001, never prints the key', async () => {
    const wakes: Array<{ url?: string; auth?: string; body: string }> = [];
    const maestro = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        wakes.push({ url: req.url, auth: req.headers.authorization, body });
        // kai runs here: the fetch is scheduled; lee is a remote (VM) agent: 400, then the gateway wakes it
        if (req.url === '/api/agents/agent-kai/amp/fetch') res.writeHead(202, { 'Content-Type': 'application/json' }).end('{"scheduled":true}');
        else if (req.url === '/api/agents/agent-lee/amp/fetch') res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"A remote agent pulls its own mail on its machine"}');
        else res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"success":true,"woken":true}');
      });
    });
    await new Promise<void>((r) => maestro.listen(0, '127.0.0.1', r));
    const host = `http://127.0.0.1:${(maestro.address() as AddressInfo).port}`;

    const provider = await startFakeProvider();
    const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-notify-key-'));
    fs.writeFileSync(path.join(keyDir, 'key'), KEY + '\n', { mode: 0o600 });
    const gw = startGateway({ AMP_PROVIDER_URL: provider.url, AMP_NOTIFY_KEY_FILE: path.join(keyDir, 'key'), NOTIFY_AGENTS_FILE: agentsFile(host) });
    try {
      const conn = await provider.nextAuthed(0);
      assert.deepEqual(conn.frames[0], { type: 'notify.auth', token: KEY });
      conn.send({ type: 'notify.connected', data: { tenant: 'acme', key_id: 'nk_1' } });
      conn.send({ type: 'pending.summary', data: { tenant: 'acme', truncated: false, agents: [{ address: 'kai@acme.amp.example.com', count: 1, oldest_queued_at: '2026-12-14T00:00:01Z' }] } });
      conn.send({ type: 'message.queued', data: { to: 'lee@acme.amp.example.com', message_id: 'msg_1', queued_at: '2026-12-14T00:00:09Z', count: 1 } });
      await until(() => wakes.length === 3);
      wakes.sort((a, b) => String(a.url).localeCompare(String(b.url)));
      assert.deepEqual(wakes, [
        { url: '/api/agents/agent-kai/amp/fetch', auth: 'Bearer tok-example', body: '{}' },
        { url: '/api/agents/agent-lee/amp/fetch', auth: undefined, body: '{}' },
        { url: '/api/agents/agent-lee/wake', auth: undefined, body: '{}' },
      ]);

      conn.close(4001, 'unauthorized');
      await until(() => gw.out.text.includes('STOPPED'));
      await sleep(1500);
      assert.equal(gw.child.exitCode, null, 'still running');
      assert.equal(provider.connections.length, 1, 'did not reconnect');
      assert.ok(!gw.out.text.includes(KEY), 'key is not in the output');
      assert.ok(!gw.out.text.includes('tok-example'), 'access token is not in the output');
    } finally {
      gw.child.kill('SIGTERM');
      await gw.exited;
      await provider.stop();
      await new Promise((r) => maestro.close(r));
    }
  });
});

