/**
 * Configuration from environment variables and the agents file.
 *
 *   AMP_PROVIDER_URL      provider base URL, e.g. https://api.example.com (serves /v1/info and /v1/ws)
 *   AMP_NOTIFY_KEY        the tenant notify key (amp_live_nk_...), or
 *   AMP_NOTIFY_KEY_FILE   a file that holds it (preferred: keeps it out of the environment)
 *   NOTIFY_AGENTS_FILE    JSON allowlist, default ./agents.json:
 *                         { "kai@acme.amp.example.com": { "host": "https://...", or http:// inside the local network, "agentId": "...", "accessToken": "..." } }
 *
 * Errors never include the key or a token. A file that holds a secret (the key file; the agents file when it
 * has an accessToken) must not be readable by other users. URLs are https, or plain http only inside the
 * local network, so the key and tokens never cross the internet in clear.
 */

import * as fs from 'fs';
import type { WakeTarget } from './waker.js';

export const NOTIFY_KEY_RE = /^amp_(live|test)_nk_[A-Za-z0-9_-]{43,}$/;

export interface Config {
  providerUrl: string;
  notifyKey: string;
  agents: Map<string, WakeTarget>;
}

export class ConfigError extends Error {}

/** Loopback, private, link-local and Tailscale ranges, *.ts.net, *.local, a one-label LAN name (as email-gateway). */
export function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)?.slice(1).map(Number);
  return v4
    ? v4[0] === 127 || v4[0] === 10 || (v4[0] === 172 && v4[1] >= 16 && v4[1] <= 31) || (v4[0] === 192 && v4[1] === 168)
      || (v4[0] === 100 && v4[1] >= 64 && v4[1] <= 127) || (v4[0] === 169 && v4[1] === 254)
    : host === '::1' || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe80:/.test(host)
      || host === 'localhost' || host.endsWith('.ts.net') || host.endsWith('.local') || (!host.includes('.') && !host.includes(':'));
}

function httpUrl(value: unknown, what: string): string {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new ConfigError(`${what} is not a URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ConfigError(`${what} must be http or https`);
  // Credentials in a URL end up in logs; a query or fragment has no meaning for a base URL
  if (url.username || url.password || url.search || url.hash) throw new ConfigError(`${what} must not carry credentials, a query or a fragment`);
  if (url.protocol === 'http:' && !isLocalHost(url.hostname)) throw new ConfigError(`${what} is plain http to ${url.hostname}, outside the local network: use https://`);
  return url.toString().replace(/\/+$/, '');
}

/** Read a file and its mode through one descriptor, so a file swapped between the two is never read unchecked. */
function readWithMode(file: string, cannot: string): { text: string; mode: number } {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    throw new ConfigError(cannot);
  }
  try {
    return { mode: fs.fstatSync(fd).mode & 0o777, text: fs.readFileSync(fd, 'utf-8') };
  } catch {
    throw new ConfigError(cannot);
  } finally {
    fs.closeSync(fd);
  }
}

/** A secret file that other users may read or change stops the start (the mode, never the content). */
function requirePrivate(file: string, mode: number, what: string): void {
  if (process.platform !== 'win32' && mode & 0o077) throw new ConfigError(`${what} ${file} is open to other users (mode ${mode.toString(8)}): run chmod 600 on it`);
}

export function parseAgents(json: string, source: string): Map<string, WakeTarget> {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new ConfigError(`${source} is not valid JSON`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`${source} must be an object keyed by AMP address`);
  const agents = new Map<string, WakeTarget>();
  for (const [key, value] of Object.entries(raw)) {
    const address = key.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+$/.test(address)) throw new ConfigError(`${source}: "${key}" is not an AMP address`);
    if (agents.has(address)) throw new ConfigError(`${source}: ${address} is listed twice`);
    const v = (value ?? {}) as Record<string, unknown>;
    if (typeof v.agentId !== 'string' || !v.agentId.trim()) throw new ConfigError(`${source}: ${address} needs an agentId`);
    if (v.accessToken !== undefined && typeof v.accessToken !== 'string') throw new ConfigError(`${source}: ${address} accessToken must be a string`);
    agents.set(address, {
      host: httpUrl(v.host, `${source}: ${address} host`),
      agentId: v.agentId.trim(),
      ...(v.accessToken ? { accessToken: v.accessToken } : {}),
    });
  }
  if (agents.size === 0) throw new ConfigError(`${source} lists no agents`);
  return agents;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (!env.AMP_PROVIDER_URL) throw new ConfigError('AMP_PROVIDER_URL is not set');
  const providerUrl = httpUrl(env.AMP_PROVIDER_URL, 'AMP_PROVIDER_URL');

  let notifyKey = env.AMP_NOTIFY_KEY?.trim() ?? '';
  if (!notifyKey && env.AMP_NOTIFY_KEY_FILE) {
    const { text, mode } = readWithMode(env.AMP_NOTIFY_KEY_FILE, 'AMP_NOTIFY_KEY_FILE cannot be read');
    requirePrivate(env.AMP_NOTIFY_KEY_FILE, mode, 'AMP_NOTIFY_KEY_FILE');
    notifyKey = text.trim();
  }
  if (!notifyKey) throw new ConfigError('Set AMP_NOTIFY_KEY or AMP_NOTIFY_KEY_FILE');
  // 16.2.1; also refuses an agent API key (amp_live_sk_) put here by mistake
  if (!NOTIFY_KEY_RE.test(notifyKey)) throw new ConfigError('The notify key does not look like a notify key (amp_live_nk_... or amp_test_nk_...)');

  const agentsFile = env.NOTIFY_AGENTS_FILE || 'agents.json';
  const { text, mode } = readWithMode(agentsFile, `Cannot read the agents file ${agentsFile} (NOTIFY_AGENTS_FILE)`);
  const agents = parseAgents(text, agentsFile);
  // The allowlist holds a secret only when it has an access token
  if ([...agents.values()].some((t) => t.accessToken)) requirePrivate(agentsFile, mode, 'NOTIFY_AGENTS_FILE');
  return { providerUrl, notifyKey, agents };
}
