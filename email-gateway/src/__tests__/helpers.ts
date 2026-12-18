/** Shared fakes for the gateway tests: a config, a fake AI Maestro, captured console output. */

import http from 'node:http';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { GatewayConfig } from '../types.js';
import { parseRouting } from '../mail-config.js';

export function tmpDir(prefix = 'email-gw-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function testConfig(routing: unknown, over: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    port: 0,
    debug: false,
    amp: {
      apiKey: 'test-key',
      agentAddress: 'email-bot@acme.aimaestro.local',
      maestroUrl: 'http://127.0.0.1:1',
      defaultAgent: 'acme-desk@acme.aimaestro.local',
      tenant: 'acme',
      inboxDir: '',
    },
    mandrill: { apiKey: '', webhookKeys: {} },
    routing: parseRouting(routing),
    imapMode: 'live',
    stateDir: tmpDir('email-state-'),
    allowFirstRun: true,
    mailboxCredentials: {},
    outbound: { pollIntervalMs: 30000 },
    storage: { attachmentsPath: tmpDir('email-att-') },
    adminToken: '',
    settingsReadOnly: false,
    emailBaseDomain: 'example.com',
    spamDropScore: null,
    ...over,
  };
}

export interface RouteCall { body: any; at: number; /** the request's Content-Length, which AI Maestro checks */ contentLength: number }

/** One AMP attachment the fake AI Maestro holds (its upload flow, as in AI Maestro's amp-attachments-service) */
export interface FakeAttachment { filename: string; content_type: string; size: number; digest: string; bytes?: Buffer; confirmed?: boolean; owner: string }

/**
 * A fake AI Maestro: answers GET /api/agents/email-index and POST /api/v1/route, recording the routes.
 * `answer` decides each route call: 'ok', a status code, or 'hang' (never answers: a timeout).
 * With `attachments`, also the AMP attachment API (upload, PUT content, confirm, status); its upload URL names another
 * origin (the mesh address), as AI Maestro's does. `attachments.refuse` answers the upload request with that status.
 */
export async function fakeMaestro(opts: {
  index?: Record<string, unknown>;
  answer?: (n: number, body: any) => 'ok' | number | 'hang';
  attachments?: { refuse?: () => number | null };
} = {}) {
  const routes: RouteCall[] = [];
  const atts = new Map<string, FakeAttachment>();
  const calls: string[] = [];
  let n = 0;
  let ids = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { chunks.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const data = raw.toString();
      const u = new URL(req.url ?? '/', 'http://x');
      const m = /^\/api\/v1\/attachments\/([^/]+)(\/content|\/confirm)?$/.exec(u.pathname);
      if (opts.attachments && (u.pathname === '/api/v1/attachments/upload' || m)) {
        calls.push(`${req.method} ${u.pathname}`);
        const send = (code: number, body: unknown) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
        const authed = req.headers.authorization === 'Bearer test-key';
        if (u.pathname === '/api/v1/attachments/upload') {
          const refused = opts.attachments.refuse?.();
          if (refused) return send(refused, { error: 'refused' });
          if (!authed) return send(401, { error: 'unauthorized' });
          const b = JSON.parse(data);
          if (!/^[a-zA-Z0-9._-]+$/.test(b.filename) || /^[.]/.test(b.filename)) return send(400, { error: 'invalid_request' });
          const id = `att_1765000000_${(++ids).toString(16).padStart(8, '0')}`;
          atts.set(id, { filename: b.filename, content_type: b.content_type, size: b.size, digest: b.digest, owner: 'gateway' });
          return send(200, { attachment_id: id, upload_url: `http://192.0.2.7:23000/api/v1/attachments/${id}/content?token=tok-${id}`, expires_at: 'x' });
        }
        const a = atts.get(m![1]);
        if (!a) return send(404, { error: 'attachment_not_found' });
        if (m![2] === '/content' && req.method === 'PUT') {
          if (u.searchParams.get('token') !== `tok-${m![1]}`) return send(401, { error: 'unauthorized' });
          const d = `sha256:${createHash('sha256').update(raw).digest('hex')}`;
          if (raw.length !== a.size || d !== a.digest) return send(422, { error: 'attachment_rejected' });
          a.bytes = raw; a.confirmed = true;
          return send(200, { ok: true, scan_status: 'basic_clean' });
        }
        if (!authed) return send(401, { error: 'unauthorized' });
        if (m![2] === '/confirm') return a.confirmed ? send(200, { attachment_id: m![1], scan_status: 'basic_clean' }) : send(409, { error: 'attachment_pending' });
        return send(200, {
          id: m![1], filename: a.filename, content_type: a.content_type, size: a.size, digest: a.digest, scan_status: a.confirmed ? 'basic_clean' : 'pending',
          uploaded_at: '2026-12-17T00:00:00Z', url: `http://192.0.2.7:23000/api/v1/attachments/${m![1]}/content?token=dl-${m![1]}`, expires_at: '2026-12-24T00:00:00Z',
        });
      }
      if (req.method === 'GET' && req.url === '/api/agents/email-index') {
        if (!opts.index) { res.writeHead(404).end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(opts.index));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/v1/route') {
        const body = JSON.parse(data);
        const a = opts.answer ? opts.answer(++n, body) : 'ok';
        if (a === 'hang') return;
        if (a !== 'ok') { res.writeHead(a).end('{"error":"refused"}'); return; }
        routes.push({ body, at: Date.now(), contentLength: Number(req.headers['content-length']) });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: `msg_${routes.length}`, status: 'delivered' }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    routes,
    /** The AMP attachment API calls, and the attachments held */
    attachmentCalls: calls,
    attachments: atts,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

/** Run fn with console.log/warn/error captured; returns everything printed. */
export async function captureConsole<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
  const lines: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const grab = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  console.log = grab; console.warn = grab; console.error = grab;
  try {
    const result = await fn();
    return { result, out: lines.join('\n') };
  } finally {
    Object.assign(console, orig);
  }
}
