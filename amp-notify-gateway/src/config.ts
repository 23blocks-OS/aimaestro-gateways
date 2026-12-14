/**
 * Configuration from environment variables and the agents file.
 *
 *   AMP_PROVIDER_URL      provider base URL, e.g. https://api.example.com (serves /v1/info and /v1/ws)
 *   AMP_NOTIFY_KEY        the tenant notify key (amp_live_nk_...), or
 *   AMP_NOTIFY_KEY_FILE   a file that holds it (preferred: keeps it out of the environment)
 *   NOTIFY_AGENTS_FILE    JSON allowlist, default ./agents.json:
 *                         { "kai@acme.amp.example.com": { "host": "http://...:23000", "agentId": "...", "accessToken": "..." } }
 *
 * Errors never include the key or a token.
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

function httpUrl(value: unknown, what: string): string {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new ConfigError(`${what} is not a URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ConfigError(`${what} must be http or https`);
  return url.toString().replace(/\/+$/, '');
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
    try {
      notifyKey = fs.readFileSync(env.AMP_NOTIFY_KEY_FILE, 'utf-8').trim();
    } catch {
      throw new ConfigError('AMP_NOTIFY_KEY_FILE cannot be read');
    }
  }
  if (!notifyKey) throw new ConfigError('Set AMP_NOTIFY_KEY or AMP_NOTIFY_KEY_FILE');
  // 16.2.1; also refuses an agent API key (amp_live_sk_) put here by mistake
  if (!NOTIFY_KEY_RE.test(notifyKey)) throw new ConfigError('The notify key does not look like a notify key (amp_live_nk_... or amp_test_nk_...)');

  const agentsFile = env.NOTIFY_AGENTS_FILE || 'agents.json';
  let json: string;
  try {
    json = fs.readFileSync(agentsFile, 'utf-8');
  } catch {
    throw new ConfigError(`Cannot read the agents file ${agentsFile} (NOTIFY_AGENTS_FILE)`);
  }
  return { providerUrl, notifyKey, agents: parseAgents(json, agentsFile) };
}
