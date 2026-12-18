/**
 * Config Management API (AMP Protocol)
 *
 * GET/PATCH endpoints for gateway configuration.
 */

import { Router, Request, Response } from 'express';
import { readFile, writeFile, chmod } from 'fs/promises';
import { resolve } from 'path';
import { APP_ROOT } from '../app-root.js';
import { parse as yamlParse, parseDocument } from 'yaml';
import { ConfigError, parseRouting, routingIssues } from '../mail-config.js';
import type { GatewayConfig } from '../types.js';
import { reloadRouting, getRoutingFilePath } from '../config.js';
import type { SecurityConfig } from '../content-security.js';


export function createConfigRouter(
  getConfig: () => GatewayConfig,
  getSecurityConfig: () => SecurityConfig,
  updateSecurityConfig: (config: SecurityConfig) => void,
  adminToken?: string
): Router {
  const router = Router();

  // G4: re-read routing.yaml from disk. Allowed when read-only: the file is the host's own settings (AI Maestro wrote
  // it), so this applies them, never a change made here. Needs ADMIN_TOKEN like every other trigger that changes routing.
  router.post('/reload', (req: Request, res: Response) => {
    if (!adminToken) {
      return res.status(403).json({ error: 'ADMIN_TOKEN required for configuration changes' });
    }
    const config = getConfig();
    try {
      reloadRouting(config);
    } catch (err) {
      return res.status(422).json({ ok: false, reloaded: false, errors: [{ scope: 'file', message: (err as Error).message }] });
    }
    const errors = routingIssues(config.routing);
    res.json({ ok: errors.length === 0, reloaded: true, errors });
  });

  // The front desk's settings come from the host settings file at every boot: a runtime change would be lost and is
  // never reviewed, so every write answers 409 before anything is read or changed (spec 3.9, SETTINGS_READ_ONLY)
  router.use((req: Request, res: Response, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD' && getConfig().settingsReadOnly) {
      return res.status(409).json({ error: 'settings are read-only on this host (SETTINGS_READ_ONLY)' });
    }
    next();
  });

  router.get('/', (req: Request, res: Response) => {
    const config = getConfig();
    res.json({
      port: config.port,
      debug: config.debug,
      protocol: 'AMP',
      amp: {
        agentAddress: config.amp.agentAddress,
        maestroUrl: config.amp.maestroUrl,
        defaultAgent: config.amp.defaultAgent,
        tenant: config.amp.tenant,
      },
      mandrill: {
        configured: !!config.mandrill.apiKey,
        tenants: Object.keys(config.mandrill.webhookKeys),
      },
      routing: {
        routeCount: Object.keys(config.routing.routes).length,
        defaultCount: Object.keys(config.routing.defaults).length,
      },
      outbound: {
        pollIntervalMs: config.outbound.pollIntervalMs,
      },
      settingsReadOnly: config.settingsReadOnly,
      // The heartbeat target's state; never the token
      platform: { configured: !!config.platform, error: config.platformError ?? null },
    });
  });

  router.get('/routing', async (req: Request, res: Response) => {
    const config = getConfig();

    const emailIndexStatus = { available: false, lastError: '' };
    try {
      const resp = await fetch(`${config.amp.maestroUrl}/api/agents/email-index`, {
        signal: AbortSignal.timeout(3000),
      });
      emailIndexStatus.available = resp.ok;
      if (!resp.ok) emailIndexStatus.lastError = `HTTP ${resp.status}`;
    } catch (err: any) {
      emailIndexStatus.lastError = err.message || 'Connection failed';
    }

    // The file's own form (agent or agents, from_rules, ...), so the UI writes back what it read
    const raw = await readRoutingFile().catch(() => ({} as Record<string, any>));
    res.json({
      routes: raw.routes ?? {},
      defaults: raw.defaults ?? {},
      emailIndex: emailIndexStatus,
    });
  });

  router.patch('/routing', async (req: Request, res: Response) => {
    if (!adminToken) {
      return res.status(403).json({ error: 'ADMIN_TOKEN required for configuration changes' });
    }

    const config = getConfig();
    const { routes, defaults } = req.body;

    // Only routes and defaults change; every other section of the file (imap, ...) is kept
    const routingPath = getRoutingFilePath();
    let routingData: Record<string, any>;
    try {
      routingData = await readRoutingFile();
    } catch {
      return res.status(500).json({ error: 'routing file unreadable' });
    }
    if (routes !== undefined) routingData.routes = routes;
    if (defaults !== undefined) routingData.defaults = defaults;
    for (const k of ['routes', 'defaults']) {
      const v = routingData[k];
      if (v && typeof v === 'object' && Object.keys(v).length === 0) delete routingData[k];
    }

    // Refuse what the loader would refuse, before the file is written
    try {
      parseRouting(routingData);
    } catch (err) {
      if (err instanceof ConfigError) return res.status(400).json({ error: err.message });
      throw err;
    }

    // Edit the parsed document, so comments and the rest of the hand-written file survive
    const doc = parseDocument(await readFile(routingPath, 'utf-8').catch(() => ''));
    if (!doc.contents) doc.contents = doc.createNode({}) as any;
    for (const k of ['routes', 'defaults'] as const) {
      if (routingData[k] === undefined) doc.delete(k);
      else doc.set(k, doc.createNode(routingData[k]));
    }
    await writeFile(routingPath, doc.toString({ indent: 2 }), 'utf-8');

    try {
      reloadRouting(config);
    } catch (err) {
      return res.status(500).json({ error: `saved, but the reload failed: ${(err as Error).message}` });
    }

    res.json({
      ok: true,
      routes: routingData.routes ?? {},
      defaults: routingData.defaults ?? {},
      // A routes change can stop a mailbox (an alias left with no route): say so
      imapErrors: config.routing.imap ? { section: config.routing.imap.error, mailboxes: config.routing.imap.mailboxErrors } : undefined,
      platformError: config.platformError ?? null,
    });
  });

  router.get('/security', (req: Request, res: Response) => {
    const secConfig = getSecurityConfig();
    res.json({
      operatorEmails: secConfig.operatorEmails,
    });
  });

  router.patch('/security', async (req: Request, res: Response) => {
    if (!adminToken) {
      return res.status(403).json({ error: 'ADMIN_TOKEN required for security configuration changes' });
    }

    const { operatorEmails } = req.body;

    if (!Array.isArray(operatorEmails)) {
      return res.status(400).json({ error: 'operatorEmails must be an array' });
    }

    const normalized = operatorEmails.map((e: string) => e.trim().toLowerCase()).filter(Boolean);

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const invalidEmails = normalized.filter((e: string) => !emailRegex.test(e));
    if (invalidEmails.length > 0) {
      return res.status(400).json({ error: `Invalid email address(es): ${invalidEmails.join(', ')}` });
    }

    const newSecConfig: SecurityConfig = { operatorEmails: normalized };
    updateSecurityConfig(newSecConfig);

    await updateEnvVariable('OPERATOR_EMAILS', normalized.join(','));

    res.json({ ok: true, operatorEmails: normalized });
  });

  router.get('/outbound', async (req: Request, res: Response) => {
    const config = getConfig();

    const now = Date.now();
    if (cachedMandrillReachable === null || now - lastMandrillCheck > HEALTH_CACHE_TTL_MS) {
      try {
        const resp = await fetch('https://mandrillapp.com/api/1.0/users/ping', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: config.mandrill.apiKey }),
          signal: AbortSignal.timeout(5000),
        });
        cachedMandrillReachable = resp.ok;
        cachedMandrillLastError = resp.ok ? '' : `HTTP ${resp.status}`;
      } catch (err: any) {
        cachedMandrillReachable = false;
        cachedMandrillLastError = err.message || 'Connection failed';
      }
      lastMandrillCheck = now;
    }

    res.json({
      pollIntervalMs: config.outbound.pollIntervalMs,
      mandrill: { reachable: cachedMandrillReachable, lastError: cachedMandrillLastError },
    });
  });

  return router;
}

async function readRoutingFile(): Promise<Record<string, any>> {
  try {
    return (yamlParse(await readFile(getRoutingFilePath(), 'utf-8')) as Record<string, any>) ?? {};
  } catch (err: any) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

let cachedMandrillReachable: boolean | null = null;
let cachedMandrillLastError: string = '';
let lastMandrillCheck = 0;
const HEALTH_CACHE_TTL_MS = 30000;

async function updateEnvVariable(key: string, value: string): Promise<void> {
  value = value.replace(/[\r\n]/g, '');
  const envPath = resolve(APP_ROOT, '.env');
  try {
    let content = await readFile(envPath, 'utf-8');
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`^${escapedKey}=.*$`, 'm');
    if (regex.test(content)) {
      content = content.replace(regex, `${key}=${value}`);
    } else {
      content += `\n${key}=${value}`;
    }
    await chmod(envPath, 0o600); // before the new content is written into it
    await writeFile(envPath, content, { encoding: 'utf-8', mode: 0o600 });
  } catch (err) {
    console.error(`[CONFIG-API] Failed to update .env: ${(err as NodeJS.ErrnoException).code || 'error'}`);
  }
}
