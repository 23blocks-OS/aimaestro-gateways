/** Config checks at the trust boundary: transport of the key and tokens, and secret file modes. */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, parseAgents, isLocalHost, ConfigError } from '../config.js';

const KEY = 'amp_test_nk_' + 'Hb5'.repeat(15);
const posix = process.platform !== 'win32';

function files(opts: { keyMode?: number; agentsMode?: number; token?: boolean; host?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-notify-config-'));
  const key = path.join(dir, 'key');
  const agents = path.join(dir, 'agents.json');
  fs.writeFileSync(key, KEY + '\n');
  fs.chmodSync(key, opts.keyMode ?? 0o600);
  const entry = { host: opts.host ?? 'https://maestro.example.com', agentId: 'agent-1', ...(opts.token ? { accessToken: 'tok-example' } : {}) };
  fs.writeFileSync(agents, JSON.stringify({ 'kai@acme.amp.example.com': entry }));
  fs.chmodSync(agents, opts.agentsMode ?? 0o600);
  return { AMP_NOTIFY_KEY_FILE: key, NOTIFY_AGENTS_FILE: agents };
}

const load = (env: Record<string, string>) => loadConfig({ AMP_PROVIDER_URL: 'https://api.example.com', ...env });

describe('config: transport', () => {
  test('plain http to a provider outside the local network is refused (the key would travel in clear)', () => {
    assert.throws(() => load({ ...files(), AMP_PROVIDER_URL: 'http://api.example.com' }), /plain http to api\.example\.com/);
  });

  test('plain http inside the local network is allowed', () => {
    for (const url of ['http://127.0.0.1:8080', 'http://10.1.2.3', 'http://192.168.1.5', 'http://100.64.0.1', 'http://box.tail1234.ts.net', 'http://nas.local', 'http://amp', 'http://[::1]:9000']) {
      assert.equal(load({ ...files(), AMP_PROVIDER_URL: url }).providerUrl.startsWith('http://'), true, url);
    }
  });

  test('an AI Maestro host over plain http outside the local network is refused', () => {
    assert.throws(() => load(files({ host: 'http://maestro.example.com:23000', token: true })), /plain http to maestro\.example\.com/);
  });

  test('credentials, a query or a fragment in a URL are refused, and not echoed', () => {
    for (const url of ['https://user:secret-pw@api.example.com', 'https://api.example.com/?k=1', 'https://api.example.com/#x']) {
      assert.throws(() => load({ ...files(), AMP_PROVIDER_URL: url }), (err: Error) => err instanceof ConfigError && !err.message.includes('secret-pw'));
    }
    assert.throws(() => parseAgents(JSON.stringify({ 'kai@acme.example.com': { host: 'https://u:p@maestro.example.com', agentId: 'a' } }), 'agents.json'), /credentials/);
  });

  test('agents.example.json passes the checks', () => {
    const example = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../agents.example.json');
    assert.equal(parseAgents(fs.readFileSync(example, 'utf-8'), 'agents.example.json').size, 2);
  });

  test('isLocalHost does not treat look-alike public names as local', () => {
    for (const h of ['8.8.8.8', '172.32.0.1', '100.128.0.1', 'example.com', 'local.example.com', 'ts.net.example.com']) assert.equal(isLocalHost(h), false, h);
  });
});

describe('config: secret file modes', { skip: !posix }, () => {
  test('a key file other users can read is refused, without its content', () => {
    assert.throws(() => load(files({ keyMode: 0o644 })), (err: Error) => /AMP_NOTIFY_KEY_FILE .* open to other users/.test(err.message) && !err.message.includes(KEY));
  });

  test('an agents file with an access token that other users can read is refused', () => {
    assert.throws(() => load(files({ token: true, agentsMode: 0o644 })), /NOTIFY_AGENTS_FILE .* open to other users/);
  });

  test('an agents file without a token may be readable; private files load', () => {
    assert.equal(load(files({ agentsMode: 0o644 })).agents.size, 1);
    assert.equal(load(files({ token: true })).notifyKey, KEY);
  });
});
