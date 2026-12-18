/**
 * The gateway as a whole process, as AI Maestro runs it: the reload trigger behind the admin token and allowed when
 * read-only (G4, POST and SIGHUP), the routing check (G3, --validate-routing), and the mailbox one-shots (G6). GATEWAY_ENTRY runs the same tests
 * against the release bundle (scripts/build-release.mjs); by default src/server.ts through tsx.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir } from './helpers.js';
import { fakeImap } from './fake-imap.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = process.env.GATEWAY_ENTRY ? [path.resolve(process.env.GATEWAY_ENTRY)] : ['--import', 'tsx', path.join(here, '..', 'server.ts')];

const ROUTING = `routes:
  "sales@acme.example": { agent: acme-sales }
defaults:
  acme: { agent: acme-desk }
imap:
  schedules: { every-5: { every: 5m } }
  mailboxes:
    acme-desk:
      tenant: acme
      host: imap.example.com
      credential: acme-desk
      groups: { all: { schedule: every-5, default: true, aliases: [sales@acme.example] } }
`;

const freePort = () => new Promise<number>((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); }); });

describe('the gateway process: reload (G4)', () => {
  const dir = tmpDir('email-proc-');
  const routingFile = path.join(dir, 'routing.yaml');
  let child: ChildProcess;
  let out = '';
  let base = '';
  const waitFor = async (re: RegExp, from = 0) => {
    for (let i = 0; i < 300 && !re.test(out.slice(from)) && child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(out.slice(from), re);
  };

  before(async () => {
    fs.writeFileSync(routingFile, ROUTING);
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, entry, {
      env: {
        PATH: process.env.PATH, HOME: dir,
        PORT: String(port), BIND_ADDRESS: '127.0.0.1', ADMIN_TOKEN: 'admin-token-test', SETTINGS_READ_ONLY: 'true',
        AMP_API_KEY: 'k', AMP_TENANT: 'acme', AMP_AGENT_ADDRESS: 'email-bot@acme.aimaestro.local', AMP_INBOX_DIR: dir, AMP_MAESTRO_URL: 'http://127.0.0.1:1',
        ROUTING_FILE: routingFile, CREDENTIALS_FD: '3', MAIL_IMAP_MODE: 'off', MAIL_SMTP_MODE: 'off', STATE_DIR: dir, ATTACHMENTS_PATH: path.join(dir, 'att'),
      },
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    });
    child.stdout!.on('data', (d) => { out += d; });
    child.stderr!.on('data', (d) => { out += d; });
    // A SIGHUP while the config loads (here: waiting on the descriptor) must not end it; it is applied once up
    await new Promise((r) => setTimeout(r, 2500));
    child.kill('SIGHUP');
    await new Promise((r) => setTimeout(r, 100));
    (child.stdio[3] as NodeJS.WritableStream).end(JSON.stringify({
      mandrill: { api_key: 'md-test', webhook_keys: { acme: 'k' } },
      mailboxes: { 'acme-desk': { username: 'desk@acme.example', app_password: 'pw-secret-proc' } },
    }));
    await waitFor(/Gateway ready/);
    await waitFor(/Routing reloaded: 1 routes/);
  });
  after(() => { child?.kill('SIGTERM'); });

  it('logs the missing authserv_id once (G8), and never a credential', () => {
    assert.strictEqual(out.match(/acme-desk has no authserv_id: every sender is outside/g)?.length, 1);
    assert.ok(!out.includes('pw-secret-proc'));
  });

  it('POST /api/config/reload needs the admin token, and works when read-only while PATCH stays 409', async () => {
    fs.writeFileSync(routingFile, ROUTING.replace('agent: acme-sales', 'agent: acme-sales-2'));
    assert.strictEqual((await fetch(`${base}/api/config/reload`, { method: 'POST' })).status, 401);
    assert.strictEqual((await fetch(`${base}/api/config/reload`, { method: 'POST', headers: { Authorization: 'Bearer wrong-token-xxxxx' } })).status, 401);
    const auth = { Authorization: 'Bearer admin-token-test' };
    const res = await fetch(`${base}/api/config/reload`, { method: 'POST', headers: auth });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(await res.json(), { ok: true, reloaded: true, errors: [] });
    const patch = await fetch(`${base}/api/config/routing`, { method: 'PATCH', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{"routes":{}}' });
    assert.strictEqual(patch.status, 409);
    const routing = await (await fetch(`${base}/api/config/routing`, { headers: auth })).json() as any;
    assert.strictEqual(routing.routes['sales@acme.example'].agent, 'acme-sales-2');
    assert.strictEqual(out.match(/has no authserv_id/g)?.length, 1, 'still logged once after a reload');
  });

  it('SIGHUP reloads; a refused file is logged and the routing in use is kept', { skip: process.platform === 'win32' }, async () => {
    let from = out.length;
    fs.writeFileSync(routingFile, ROUTING.replace('"sales@acme.example": { agent: acme-sales }', '"sales@acme.example": { agent: acme-sales }\n  "jobs@acme.example": { agent: acme-hr }'));
    child.kill('SIGHUP');
    await waitFor(/Routing reloaded: 2 routes/, from);
    from = out.length;
    fs.writeFileSync(routingFile, 'routes: [');
    child.kill('SIGHUP');
    await waitFor(/Reload on SIGHUP refused, the routing in use is kept: .* is not valid YAML/, from);
    assert.strictEqual(child.exitCode, null, 'still running');
  });
});

describe('--validate-routing (G3)', () => {
  const run = (args: string[], input?: string) => {
    const r = spawnSync(process.execPath, [...entry, '--validate-routing', ...args], { input, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmpDir('email-cli-') } });
    return { code: r.status, json: JSON.parse(r.stdout.trim()), stdout: r.stdout };
  };

  it('a good file: ok, exit 0, one JSON line and nothing else on stdout', () => {
    const f = path.join(tmpDir(), 'routing.yaml');
    fs.writeFileSync(f, ROUTING);
    const r = run([f, '--credentials', 'acme-desk']);
    assert.deepStrictEqual([r.code, r.json], [0, { ok: true, errors: [] }]);
    assert.strictEqual(r.stdout.trim().split('\n').length, 1);
  });

  it('from stdin; a missing credential, a refused file, a usage error', () => {
    const missing = run(['-', '--credentials', 'other'], ROUTING);
    assert.strictEqual(missing.code, 1);
    assert.deepStrictEqual(missing.json.errors.map((e: any) => [e.scope, e.name]), [['mailbox', 'acme-desk']]);
    assert.deepStrictEqual(run(['-'], '').json.errors, [{ scope: 'file', message: 'routing file is empty' }]);
    const bad = run(['-'], 'routes:\n  "x@acme.example": { agent: a, agents: [b] }\n');
    assert.strictEqual(bad.code, 1);
    assert.strictEqual(bad.json.errors[0].scope, 'file');
    assert.match(bad.json.errors[0].message, /not both/);
    assert.strictEqual(run([path.join(tmpDir(), 'nope.yaml')]).json.errors[0].message.includes('ENOENT'), true);
    assert.strictEqual(run([]).code, 2);
    assert.strictEqual(run(['-', '--bogus']).code, 2);
  });
});

describe('one-shots beside CREDENTIALS_FD (G6 with G2)', () => {
  it('--check-mailbox takes the password from stdin, never reads the descriptor, and runs from this entry', async () => {
    const PASS = 'CANARY-SECRET-PROC-4711';
    const srv = await fakeImap({ pass: PASS, folders: { INBOX: { uidValidity: 1, messages: [] } } });
    try {
      // fd 3 is an open pipe nobody writes or closes: a one-shot that read it would hang until the test times out
      const p = spawn(process.execPath, [...entry, '--check-mailbox', '--host', 'localhost', '--port', String(srv.port), '--user', 'desk@acme.example'], {
        env: { PATH: process.env.PATH, HOME: tmpDir('email-cli-'), CREDENTIALS_FD: '3' },
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      p.stdout!.on('data', (c) => { stdout += c; });
      p.stderr!.on('data', (c) => { stderr += c; });
      p.stdin!.end(`${PASS}\n`);
      const status = await new Promise((r) => p.on('close', r));
      // The test certificate is not trusted outside the tests: the command reached the server and answered
      assert.strictEqual(status, 1, stdout + stderr);
      assert.strictEqual(JSON.parse(stdout).error, 'tls-error');
      assert.ok(!stdout.includes(PASS) && !stderr.includes(PASS));
    } finally {
      await srv.close();
    }
  });
});
