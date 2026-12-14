/** Shared fakes for the gateway tests: a config, a fake AI Maestro, captured console output. */

import http from 'node:http';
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

/**
 * A fake AI Maestro: answers GET /api/agents/email-index and POST /api/v1/route, recording the routes.
 * `answer` decides each route call: 'ok', a status code, or 'hang' (never answers: a timeout).
 */
export async function fakeMaestro(opts: { index?: Record<string, unknown>; answer?: (n: number, body: any) => 'ok' | number | 'hang' } = {}) {
  const routes: RouteCall[] = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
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
