import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, reloadRouting } from '../config.js';
import { parseAttachmentOrigins } from '../amp-attachments.js';
import { tmpDir, captureConsole } from './helpers.js';

const ROUTING = `defaults:
  acme: { agent: acme-desk }
imap:
  schedules: { every-5: { every: 5m } }
  mailboxes:
    acme-desk:
      tenant: acme
      host: imap.example.com
      credential: acme-desk
      authserv_id: mx.example.com
      groups: { all: { schedule: every-5, default: true } }
`;
const CREDS_MAILBOX = 'mailboxes:\n  acme-desk: { username: desk@acme.example, app_password: pw }\n';
const CREDS_MANDRILL = 'mandrill:\n  api_key: md-test\n  webhook_keys: { acme: k }\n';

let dir: string;
const saved = { ...process.env };
const keyFile = path.join(tmpDir('email-key-'), 'amp-signing.pem');
fs.writeFileSync(keyFile, crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
function files(routing: string, creds: string, mode?: string) {
  fs.writeFileSync(path.join(dir, 'routing.yaml'), routing);
  fs.writeFileSync(path.join(dir, 'credentials.yaml'), creds, { mode: 0o600 });
  if (mode === undefined) delete process.env.MAIL_IMAP_MODE; else process.env.MAIL_IMAP_MODE = mode;
}
beforeEach(() => {
  dir = tmpDir('email-cfg-');
  Object.assign(process.env, {
    AMP_API_KEY: 'k', AMP_AGENT_ADDRESS: 'email-bot@acme.aimaestro.local', AMP_TENANT: 'acme', AMP_INBOX_DIR: dir,
    ROUTING_FILE: path.join(dir, 'routing.yaml'), CREDENTIALS_FILE: path.join(dir, 'credentials.yaml'),
    AMP_SIGNING_KEY_FILE: keyFile,
    AMP_MAESTRO_URL: 'http://127.0.0.1:1', // a mutated guard must never bootstrap against a real AI Maestro
  });
});
afterEach(() => { process.env = { ...saved }; });

describe('loadConfig: Mandrill section', () => {
  it('may be left out when IMAP is on and a mailbox starts', async () => {
    files(ROUTING, CREDS_MAILBOX, 'live');
    const c = await loadConfig();
    assert.strictEqual(c.mandrill.apiKey, '');
    assert.deepStrictEqual(c.routing.imap!.mailboxes.map((m) => m.name), ['acme-desk']);
  });
  it('is required when MAIL_IMAP_MODE is off (default)', async () => {
    files(ROUTING, CREDS_MAILBOX);
    await assert.rejects(loadConfig(), /Missing mandrill section/);
  });
  it('is required when no mailbox starts (missing credential)', async () => {
    files(ROUTING, '', 'live');
    await assert.rejects(loadConfig(), /Missing mandrill section/);
  });
  it('is required when the imap section is refused whole', async () => {
    files(ROUTING.replace('every: 5m', 'every: 5s'), CREDS_MAILBOX, 'live');
    await assert.rejects(loadConfig(), /Missing mandrill section/);
  });
  it('is required without an imap section, as before', async () => {
    files('defaults:\n  acme: { agent: acme-desk }\n', '', 'live');
    await assert.rejects(loadConfig(), /Missing mandrill section/);
  });
});

describe('loadConfig: credentials and mode', () => {
  it('a missing credential stops the mailbox, and is reported with IMAP off too (spec 3.9: validated whatever the mode)', async () => {
    files(ROUTING, CREDS_MANDRILL, 'live');
    const on = await loadConfig();
    assert.deepStrictEqual(on.routing.imap!.mailboxes, []);
    assert.match(on.routing.imap!.mailboxErrors['acme-desk'], /credential "acme-desk"/);
    files(ROUTING, CREDS_MANDRILL, 'off');
    const off = await loadConfig();
    assert.match(off.routing.imap!.mailboxErrors['acme-desk'], /credential "acme-desk"/);
    files(ROUTING, CREDS_MANDRILL + CREDS_MAILBOX, 'off');
    assert.deepStrictEqual((await loadConfig()).routing.imap!.mailboxErrors, {});
  });
  it('a bad MAIL_IMAP_MODE refuses to start', async () => {
    files(ROUTING, CREDS_MANDRILL + CREDS_MAILBOX, 'on');
    await assert.rejects(loadConfig(), /MAIL_IMAP_MODE must be off, shadow or live/);
  });
  it('a secret in routing.yaml refuses to start', async () => {
    files(ROUTING.replace('credential: acme-desk', 'credential: acme-desk\n      password: x'), CREDS_MANDRILL, 'off');
    await assert.rejects(loadConfig(), /secrets do not belong in the routing file/);
  });
  it('mailbox credentials are kept out of the routing config', async () => {
    files(ROUTING, CREDS_MANDRILL + CREDS_MAILBOX, 'live');
    const c = await loadConfig();
    assert.ok(!JSON.stringify(c.routing).includes('pw'));
    assert.strictEqual(c.mailboxCredentials['acme-desk'].password, 'pw');
  });
});

describe('reloadRouting', () => {
  it('an invalid file is refused and the routing in use is kept', async () => {
    files(ROUTING, CREDS_MANDRILL + CREDS_MAILBOX, 'live');
    const c = await loadConfig();
    const before = c.routing;
    fs.writeFileSync(path.join(dir, 'routing.yaml'), 'routes:\n  "x@acme.example": { agent: a, agents: [b] }\n');
    assert.throws(() => reloadRouting(c), /not both/);
    assert.strictEqual(c.routing, before);
  });
  it('a valid file is applied, with credentials checked again', async () => {
    files(ROUTING, CREDS_MANDRILL + CREDS_MAILBOX, 'live');
    const c = await loadConfig();
    fs.writeFileSync(path.join(dir, 'routing.yaml'), ROUTING.replace('credential: acme-desk', 'credential: other'));
    reloadRouting(c);
    assert.match(c.routing.imap!.mailboxErrors['acme-desk'], /credential "other"/);
  });
  it('an empty file is refused (a writer that truncates first): the routing in use is kept', async () => {
    files(ROUTING, CREDS_MANDRILL + CREDS_MAILBOX, 'live');
    const c = await loadConfig();
    const before = c.routing;
    fs.writeFileSync(path.join(dir, 'routing.yaml'), '');
    assert.throws(() => reloadRouting(c), /is empty/);
    assert.strictEqual(c.routing, before);
  });
  it('a credential named like an Object method is not a credential', async () => {
    files(ROUTING.replace('credential: acme-desk', 'credential: toString'), CREDS_MANDRILL + CREDS_MAILBOX, 'live');
    const c = await loadConfig();
    assert.match(c.routing.imap!.mailboxErrors['acme-desk'], /credential "toString"/);
  });
});

describe('loadConfig: no built-in agent name (spec 3.9)', () => {
  it('AMP_DEFAULT_AGENT unset means none; set, it is kept as given', async () => {
    files(ROUTING, CREDS_MANDRILL);
    delete process.env.AMP_DEFAULT_AGENT;
    assert.strictEqual((await loadConfig()).amp.defaultAgent, null);
    process.env.AMP_DEFAULT_AGENT = 'acme-desk@acme.aimaestro.local';
    assert.strictEqual((await loadConfig()).amp.defaultAgent, 'acme-desk@acme.aimaestro.local');
  });
  it('no source file names an agent of its own: every agent comes from configuration', () => {
    const src = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    for (const f of fs.readdirSync(src, { recursive: true }) as string[]) {
      if (!f.endsWith('.ts') || f.includes('__tests__')) continue;
      const text = fs.readFileSync(path.join(src, f), 'utf8');
      assert.ok(!/[a-z0-9-]+@\$\{[^}]*\}\.aimaestro\.local/.test(text), `${f} builds an agent address from a fixed name`);
    }
  });
});

describe('loadConfig: a bad timers value', () => {
  it('stops IMAP and SMTP, not the process: Mandrill keeps running and /health can show the path', async () => {
    files(ROUTING + '  timers:\n    postmaster_digest: { at: "25:00", to: acme-postmaster }\n', CREDS_MANDRILL + CREDS_MAILBOX, 'live');
    const c = await loadConfig();
    assert.match(c.routing.imap!.error!, /imap\.timers\.postmaster_digest\.at/);
    assert.strictEqual(c.mandrill.apiKey, 'md-test');
  });
});

describe('loadConfig: platform heartbeat settings', () => {
  const TOKEN_CREDS = CREDS_MANDRILL + 'platform:\n  gateway_token: CANARY-TOKEN-77\n';
  it('PLATFORM_URL, COMPANY_ID and platform.gateway_token make the heartbeat target', async () => {
    files(ROUTING, TOKEN_CREDS, 'off');
    Object.assign(process.env, { PLATFORM_URL: 'https://platform.example/internal/v1', COMPANY_ID: 'acme-co' });
    const c = await loadConfig();
    assert.deepStrictEqual(c.platform, { url: 'https://platform.example/internal/v1', companyId: 'acme-co', token: 'CANARY-TOKEN-77' });
    assert.strictEqual(c.platformError, null);
  });
  it('a bad setting starts the gateway unhealthy (no heartbeat), logged by key name without the token', async () => {
    files(ROUTING, TOKEN_CREDS, 'off');
    Object.assign(process.env, { PLATFORM_URL: 'http://platform.example', COMPANY_ID: 'acme-co' });
    const { result: c, out } = await captureConsole(() => loadConfig());
    assert.strictEqual(c.platform, null);
    assert.match(c.platformError!, /^PLATFORM_URL: must be https/);
    assert.match(out, /Heartbeat refused: PLATFORM_URL/);
    assert.ok(!out.includes('CANARY-TOKEN-77'));
  });
  it('no PLATFORM_URL: no heartbeat', async () => {
    files(ROUTING, TOKEN_CREDS, 'off');
    delete process.env.PLATFORM_URL;
    const c = await loadConfig();
    assert.strictEqual(c.platform, null);
    assert.strictEqual(c.platformError, null);
  });
});

describe('loadConfig: ATTACHMENTS_PATH is never served', () => {
  it('a path inside ui/dist (or ui/dist itself) is refused; one beside it is fine', async () => {
    const { UI_DIST_PATH, servedBy } = await import('../config.js');
    files(ROUTING, CREDS_MAILBOX, 'shadow');
    for (const p of [UI_DIST_PATH, path.join(UI_DIST_PATH, 'files'), path.join(UI_DIST_PATH, 'a', '..', 'b')]) {
      process.env.ATTACHMENTS_PATH = p;
      await assert.rejects(loadConfig(), /inside the served UI folder/, p);
    }
    assert.strictEqual(servedBy(path.join(UI_DIST_PATH, '..', 'dist-attachments')), false);
    assert.strictEqual(servedBy(path.join(UI_DIST_PATH, '..x')), true, 'a folder inside named "..x"');
    const served = path.join(dir, 'dist');
    fs.mkdirSync(served);
    fs.symlinkSync(served, path.join(dir, 'link-to-dist'));
    assert.strictEqual(servedBy(path.join(dir, 'link-to-dist', 'files'), served), true, 'a link to the served folder');
    process.env.ATTACHMENTS_PATH = path.join(dir, 'attachments');
    await loadConfig();
  });
});

describe('loadConfig: AMP signing and bootstrap (spec 3.9, test 26)', () => {
  it('a live mail transport without a signing key is a configuration error; shadow without one only warns', async () => {
    for (const k of ['MAIL_IMAP_MODE', 'MAIL_SMTP_MODE']) {
      files(ROUTING, CREDS_MANDRILL + CREDS_MAILBOX, 'shadow');
      delete process.env.AMP_SIGNING_KEY_FILE; // the bootstrap path under AMP_INBOX_DIR: empty here
      process.env[k] = 'live';
      await assert.rejects(loadConfig(), /never routed unsigned/, k);
      delete process.env[k];
    }
    files(ROUTING, CREDS_MANDRILL + CREDS_MAILBOX, 'shadow');
    delete process.env.AMP_SIGNING_KEY_FILE;
    await loadConfig();
  });

  it('a set AMP_SIGNING_KEY_FILE that is not a usable key stops the start in every mode', async () => {
    files(ROUTING, CREDS_MANDRILL + CREDS_MAILBOX, 'off');
    process.env.AMP_SIGNING_KEY_FILE = path.join(dir, 'missing-key.pem');
    await assert.rejects(loadConfig(), /not a readable Ed25519 private key/);
  });

  it('AMP_SIGNING_KEY_FILE needs AMP_AGENT_ADDRESS, and is never bootstrapped over', async () => {
    files(ROUTING, CREDS_MANDRILL + CREDS_MAILBOX, 'shadow');
    delete process.env.AMP_AGENT_ADDRESS;
    await assert.rejects(loadConfig(), /AMP_AGENT_ADDRESS is not/);
    process.env.AMP_AGENT_ADDRESS = 'email-bot@acme.aimaestro.local';
    delete process.env.AMP_API_KEY;
    await assert.rejects(loadConfig(), /AMP_SIGNING_KEY_FILE is set: refusing to register/);
  });

  it('AMP_AUTO_BOOTSTRAP=false refuses to start without an identity; other values are refused', async () => {
    files(ROUTING, CREDS_MANDRILL + CREDS_MAILBOX, 'shadow');
    delete process.env.AMP_API_KEY;
    delete process.env.AMP_SIGNING_KEY_FILE;
    process.env.AMP_AUTO_BOOTSTRAP = 'false';
    await assert.rejects(loadConfig(), /AMP_AUTO_BOOTSTRAP=false/);
    process.env.AMP_AUTO_BOOTSTRAP = 'no';
    process.env.AMP_API_KEY = 'k'; // checked even when there is a key
    await assert.rejects(loadConfig(), /AMP_AUTO_BOOTSTRAP must be true or false/);
  });
});

describe('AMP_MAESTRO_URL transport', () => {
  it('https anywhere; plain http only inside the local network; never credentials', async () => {
    const { checkMaestroUrl } = await import('../config.js');
    for (const ok of ['https://maestro.acme.example', 'http://127.0.0.1:23000', 'http://localhost:23000', 'http://10.0.0.5:23000',
      'http://172.20.1.1', 'http://192.168.1.9:23000', 'http://100.101.102.103:23000', 'http://acme-host.tail1234.ts.net:23000',
      'http://acme-mini.local:23000', 'http://acme-mini:23000', 'http://[::1]:23000', 'http://[fd7a:115c:a1e0::1]:23000']) {
      assert.strictEqual(checkMaestroUrl(ok), ok, ok);
    }
    for (const bad of ['http://maestro.acme.example', 'http://8.8.8.8:23000', 'http://172.32.0.1', 'http://100.128.0.1',
      'http://[2001:db8::1]', 'ftp://10.0.0.1', 'https://u:p@maestro.acme.example', 'https://maestro.acme.example/?k=1', 'not a url']) {
      assert.throws(() => checkMaestroUrl(bad), /AMP_MAESTRO_URL/, bad);
    }
  });

  it('a plain-http public AMP_MAESTRO_URL is refused at load', async () => {
    files(ROUTING, CREDS_MANDRILL + CREDS_MAILBOX, 'shadow');
    process.env.AMP_MAESTRO_URL = 'http://maestro.acme.example';
    await assert.rejects(loadConfig(), /outside the local network/);
  });
});

describe('loadConfig: secret files', () => {
  it('a credentials file open to other users stops the start', async () => {
    files(ROUTING, CREDS_MANDRILL + CREDS_MAILBOX, 'shadow');
    fs.chmodSync(path.join(dir, 'credentials.yaml'), 0o644);
    await assert.rejects(loadConfig(), /open to other users \(mode 644\)/);
  });

  it('a YAML error in the credentials file names the line, never its text', async () => {
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(`${w.name} ${w.message}`);
    process.on('warning', onWarning);
    files(ROUTING, 'mandrill:\n  api_key: !foo CANARY-SECRET-78\n  webhook_keys: { acme: k }\n', 'shadow');
    await loadConfig().catch(() => {});
    await new Promise((r) => setImmediate(r));
    process.off('warning', onWarning);
    assert.ok(!warnings.join('\n').includes('CANARY-SECRET-78'), 'no parser warning quotes the line');
    files(ROUTING, 'mandrill:\n  api_key: "CANARY-SECRET-77\n  x: [\n', 'shadow');
    const err = await loadConfig().then(() => null, (e: Error) => e);
    assert.ok(err, 'refused');
    assert.match(err!.message, /is not valid YAML/);
    assert.ok(!err!.message.includes('CANARY-SECRET-77'), err!.message);
  });
});


describe('loadConfig: credentials from an inherited descriptor (G2, CREDENTIALS_FD)', () => {
  const CREDS = { mandrill: { api_key: 'md-test', webhook_keys: { acme: 'k' } }, mailboxes: { 'acme-desk': { username: 'desk@acme.example', app_password: 'pw-from-fd' } }, amp: { api_key: 'amp-from-fd' }, admin_token: 'admin-from-fd' };
  /** A descriptor on a temp file holding the text (a regular file reads the same way as the pipe) */
  const fdOf = (text: string) => {
    const f = path.join(dir, 'creds.json');
    fs.writeFileSync(f, text, { mode: 0o600 });
    const fd = fs.openSync(f, 'r');
    fs.unlinkSync(f);
    return fd;
  };

  it('reads the credentials file\'s shape as JSON, the file is not read, the descriptor is closed', async () => {
    files(ROUTING, 'not: [valid', 'live');
    fs.unlinkSync(path.join(dir, 'credentials.yaml')); // never read: it is gone
    delete process.env.AMP_API_KEY;
    delete process.env.ADMIN_TOKEN;
    const fd = fdOf(JSON.stringify(CREDS));
    process.env.CREDENTIALS_FD = String(fd);
    const c = await loadConfig();
    assert.strictEqual(c.mailboxCredentials['acme-desk'].password, 'pw-from-fd');
    assert.strictEqual(c.amp.apiKey, 'amp-from-fd');
    assert.strictEqual(c.adminToken, 'admin-from-fd');
    assert.strictEqual(c.mandrill.apiKey, 'md-test');
    assert.throws(() => fs.fstatSync(fd), /EBADF/, 'closed after the read');
  });

  it('the descriptor wins over the environment (a stray .env cannot replace what the parent passed)', async () => {
    files(ROUTING, '', 'live');
    process.env.ADMIN_TOKEN = 'admin-env';
    process.env.CREDENTIALS_FD = String(fdOf(JSON.stringify(CREDS)));
    const c = await loadConfig();
    assert.strictEqual(c.adminToken, 'admin-from-fd');
    assert.strictEqual(c.amp.apiKey, 'amp-from-fd');
  });

  it('a secret of the wrong type stops the start; no AMP key never bootstraps a new identity', async () => {
    files(ROUTING, '', 'live');
    for (const bad of [{ admin_token: 42 }, { admin_token: ' ' }, { amp: { api_key: ['x'] } }]) {
      process.env.CREDENTIALS_FD = String(fdOf(JSON.stringify({ ...CREDS, ...bad })));
      await assert.rejects(loadConfig(), /CREDENTIALS_FD: (admin_token|amp.api_key) must be a non-empty string/);
    }
    delete process.env.AMP_API_KEY;
    delete process.env.AMP_SIGNING_KEY_FILE;
    process.env.CREDENTIALS_FD = String(fdOf(JSON.stringify({ ...CREDS, amp: undefined })));
    await assert.rejects(loadConfig(), /refusing to register a new one/);
  });

  it('mandrill.webhook_keys must map tenants to keys (a string would make one-character keys)', async () => {
    files(ROUTING, '', 'live');
    process.env.CREDENTIALS_FD = String(fdOf(JSON.stringify({ ...CREDS, mandrill: { api_key: 'md', webhook_keys: 'abc' } })));
    await assert.rejects(loadConfig(), /webhook_keys must map each tenant/);
  });

  it('bad JSON, a non-object or a bad descriptor stops the start, and the error never quotes the content', async () => {
    files(ROUTING, '', 'live');
    const cases: Array<[string, RegExp]> = [
      [String(fdOf('{"mailboxes": {"acme-desk": {"app_password": "CANARY-SECRET-91"')), /is not valid JSON/],
      [String(fdOf('{"amp": {"api_key": CANARY-SECRET-93}}')), /is not valid JSON/], // JSON.parse's own message would quote this
      [String(fdOf('["CANARY-SECRET-92"]')), /must hold a JSON object/],
      ['2', /descriptor number of 3 or more/],
      ['three', /descriptor number of 3 or more/],
      ['987', /could not be read \(EBADF\)/],
    ];
    for (const [fd, why] of cases) {
      process.env.CREDENTIALS_FD = fd;
      const { result: err, out } = await captureConsole(() => loadConfig().then(() => null, (e: Error) => e));
      assert.ok(err, `refused: ${fd}`);
      assert.match(err!.message, why);
      assert.ok(!(err!.message + out).includes('CANARY-SECRET'), err!.message);
    }
  });

  it('end to end: a child reads them from a real pipe on fd 3, as AI Maestro passes them', async () => {
    files(ROUTING, '', 'live');
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(path.dirname(fileURLToPath(import.meta.url)), 'creds-fd-child.ts'), 'pw-from-fd', 'amp-from-fd', 'admin-from-fd'], {
      env: { ...process.env, CREDENTIALS_FD: '3', CREDENTIALS_FILE: path.join(dir, 'missing.yaml'), AMP_API_KEY: '', ADMIN_TOKEN: '' },
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout!.on('data', (d) => { out += d; });
    child.stderr!.on('data', (d) => { out += d; });
    // Written after the child started: it waits for the end of the pipe
    setTimeout(() => (child.stdio[3] as NodeJS.WritableStream).end(JSON.stringify(CREDS)), 200);
    const code = await new Promise((r) => child.on('exit', r));
    assert.strictEqual(code, 0, out);
    const got = JSON.parse(out.trim().split('\n').at(-1)!);
    assert.deepStrictEqual(got, { mailboxes: ['acme-desk'], passwordFromPipe: true, ampKeyFromPipe: true, adminTokenFromPipe: true, fdOpen: false });
    for (const s of ['pw-from-fd', 'amp-from-fd', 'admin-from-fd']) assert.ok(!out.split('\n').slice(0, -2).join('\n').includes(s), `${s} never logged`);
  });
});

describe('AMP_ATTACHMENT_ORIGINS (G10)', () => {
  it('a comma list of http(s) origins; anything else stops the start', () => {
    assert.deepStrictEqual(parseAttachmentOrigins(' http://192.0.2.7:23000/ , https://peer.acme.example '), ['http://192.0.2.7:23000', 'https://peer.acme.example']);
    assert.deepStrictEqual(parseAttachmentOrigins(undefined), []);
    assert.throws(() => parseAttachmentOrigins('file:///etc'), /not http or https/);
    assert.throws(() => parseAttachmentOrigins('peer'), /not a URL/);
    assert.throws(() => parseAttachmentOrigins('http://u:p@peer.acme.example'), /user or password/);
  });
});
