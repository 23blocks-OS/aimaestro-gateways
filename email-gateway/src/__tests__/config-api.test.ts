import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { parse as yamlParse } from 'yaml';
import { createConfigRouter } from '../api/config-api.js';
import { testConfig, tmpDir } from './helpers.js';

const file = path.join(tmpDir(), 'routing.yaml');
const original = `# Acme routing: keep this comment
routes:
  "sales@acme.example":
    agent: acme-sales
  "security@acme.example":
    agents: [acme-security, acme-counsel]
defaults:
  acme:
    agent: acme-desk
imap:
  timezone: UTC
  schedules:
    every-5: { every: 5m }
  mailboxes:
    acme-desk:
      tenant: acme
      host: imap.example.com
      credential: acme-desk
      authserv_id: mx.example.com
      groups:
        all: { schedule: every-5, default: true, aliases: [sales@acme.example] }
`;

let server: Server;
let url: string;
before(async () => {
  process.env.ROUTING_FILE = file;
  fs.writeFileSync(file, original);
  const config = testConfig(yamlParse(original));
  const app = express();
  app.use(express.json());
  app.use('/api/config', createConfigRouter(() => config, () => ({ operatorEmails: [] }), () => {}, 'admin'));
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/config/routing`;
});
after(() => { server.close(); delete process.env.ROUTING_FILE; });

const patch = (body: unknown) => fetch(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('PATCH /api/config/routing', () => {
  it('changing routes from the UI keeps the imap section and the copy list', async () => {
    const got = await (await fetch(url)).json() as any;
    // The UI reads the file's own form and writes it back with one route added
    assert.deepStrictEqual(got.routes['security@acme.example'], { agents: ['acme-security', 'acme-counsel'] });
    const res = await patch({ routes: { ...got.routes, 'jobs@acme.example': { agent: 'acme-hr', host: 'localhost' } } });
    assert.strictEqual(res.status, 200);
    const written = yamlParse(fs.readFileSync(file, 'utf8'));
    assert.ok(written.imap?.mailboxes?.['acme-desk'], 'imap section kept');
    assert.deepStrictEqual(written.routes['security@acme.example'], { agents: ['acme-security', 'acme-counsel'] });
    assert.strictEqual(written.routes['jobs@acme.example'].agent, 'acme-hr');
    assert.match(fs.readFileSync(file, 'utf8'), /# Acme routing: keep this comment/);
  });

  it('a routes change that stops a mailbox says so', async () => {
    // Drop the route and the tenant default the mailbox's alias needs
    const res = await patch({ routes: { 'jobs@acme.example': { agent: 'acme-hr' } }, defaults: {} });
    assert.strictEqual(res.status, 200);
    const body = await res.json() as any;
    assert.match(body.imapErrors.mailboxes['acme-desk'], /alias sales@acme.example has no route/);
  });

  it('an invalid route is refused before the file is written', async () => {
    const before = fs.readFileSync(file, 'utf8');
    const res = await patch({ routes: { 'x@acme.example': { agent: 'a', agents: ['b'] } } });
    assert.strictEqual(res.status, 400);
    assert.match(((await res.json()) as any).error, /not both/);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
  });
});

describe('SETTINGS_READ_ONLY (spec test 33)', () => {
  it('both PATCH routes answer 409 and change nothing, even with the admin token', async () => {
    const roFile = path.join(tmpDir(), 'routing.yaml');
    fs.writeFileSync(roFile, original);
    const config = { ...testConfig(yamlParse(original)), settingsReadOnly: true };
    let securityChanged = false;
    const app = express();
    app.use(express.json());
    app.use('/api/config', createConfigRouter(() => config, () => ({ operatorEmails: [] }), () => { securityChanged = true; }, 'admin'));
    const srv = await new Promise<Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/config`;
    const saved = process.env.ROUTING_FILE;
    process.env.ROUTING_FILE = roFile;
    try {
      const send = (p: string, body: unknown) => fetch(`${base}${p}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin' }, body: JSON.stringify(body) });
      const r1 = await send('/routing', { routes: { 'evil@acme.example': { agent: 'acme-evil' } } });
      const r2 = await send('/security', { operatorEmails: ['boss@evil.example'] });
      assert.strictEqual(r1.status, 409);
      assert.strictEqual(r2.status, 409);
      assert.strictEqual(fs.readFileSync(roFile, 'utf8'), original);
      assert.strictEqual(securityChanged, false);
      assert.strictEqual(((await (await fetch(base)).json()) as any).settingsReadOnly, true);
      assert.strictEqual((await fetch(`${base}/routing`)).status, 200, 'reading still works');
    } finally {
      process.env.ROUTING_FILE = saved;
      srv.close();
    }
  });

  it('SETTINGS_READ_ONLY takes true or false only', async () => {
    const { parseReadOnly } = await import('../config.js');
    assert.strictEqual(parseReadOnly('true'), true);
    assert.strictEqual(parseReadOnly(' TRUE '), true);
    assert.strictEqual(parseReadOnly(undefined), false);
    assert.strictEqual(parseReadOnly('false'), false);
    for (const bad of ['yes', '1', 'on']) assert.throws(() => parseReadOnly(bad), /must be true or false/);
  });
});

describe('POST /api/config/reload (G4)', () => {
  async function serve(adminToken: string, readOnly = true) {
    const roFile = path.join(tmpDir(), 'routing.yaml');
    fs.writeFileSync(roFile, original);
    const config = { ...testConfig(yamlParse(original)), settingsReadOnly: readOnly, mailboxCredentials: { 'acme-desk': { username: 'desk@acme.example', password: 'pw' } } };
    const app = express();
    app.use(express.json());
    app.use('/api/config', createConfigRouter(() => config, () => ({ operatorEmails: [] }), () => {}, adminToken));
    const srv = await new Promise<Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const saved = process.env.ROUTING_FILE;
    process.env.ROUTING_FILE = roFile;
    const reload = () => fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/config/reload`, { method: 'POST' });
    return { config, roFile, reload, close: () => { process.env.ROUTING_FILE = saved; srv.close(); } };
  }

  it('applies the file on disk when settings are read-only, and lists what the gateway refused', async () => {
    const t = await serve('admin');
    try {
      fs.writeFileSync(t.roFile, original.replace('    agent: acme-sales', '    agent: acme-sales-2').replace('credential: acme-desk', 'credential: acme-other'));
      const res = await t.reload();
      assert.strictEqual(res.status, 200);
      assert.strictEqual(t.config.routing.routes['sales@acme.example'].agent, 'acme-sales-2');
      const body = await res.json() as any;
      assert.strictEqual(body.reloaded, true);
      assert.strictEqual(body.ok, false);
      assert.deepStrictEqual(body.errors.map((e: any) => [e.scope, e.name]), [['mailbox', 'acme-desk']]);
      assert.match(body.errors[0].message, /credential "acme-other"/);
    } finally { t.close(); }
  });

  it('a refused or missing file keeps the routing in use (422)', async () => {
    const t = await serve('admin');
    try {
      const before = t.config.routing;
      fs.writeFileSync(t.roFile, 'routes:\n  "x@acme.example": { agent: a, agents: [b] }\n');
      const r1 = await t.reload();
      assert.strictEqual(r1.status, 422);
      assert.match(((await r1.json()) as any).errors[0].message, /not both/);
      fs.unlinkSync(t.roFile);
      const r2 = await t.reload();
      assert.strictEqual(r2.status, 422);
      assert.match(((await r2.json()) as any).errors[0].message, /not found/);
      assert.strictEqual(t.config.routing, before);
    } finally { t.close(); }
  });

  it('without ADMIN_TOKEN the reload is refused (403), as every routing change is', async () => {
    const t = await serve('', false);
    try {
      const before = t.config.routing;
      fs.writeFileSync(t.roFile, original.replace('    agent: acme-sales', '    agent: acme-evil'));
      assert.strictEqual((await t.reload()).status, 403);
      assert.strictEqual(t.config.routing, before);
    } finally { t.close(); }
  });
});
