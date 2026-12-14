/**
 * Wakes AI Maestro agents: POST {host}/api/agents/{id}/wake with an empty body.
 *
 * The wake is content-free (no subject, sender or body: the gateway never has them) and never
 * marks anything read. The agent fetches its own mail with its own key (AMP spec 12.6, 16.7).
 *
 * Coalescing: at most one wake per agent per interval (default 10 s). A request inside the
 * interval schedules one trailing wake at the end of it, so the last message of a burst is
 * never dropped.
 */

import { errLine, type Logger } from './log.js';

export interface WakeTarget {
  /** AI Maestro base URL, e.g. http://maestro.example.com:23000 */
  host: string;
  /** AI Maestro agent id */
  agentId: string;
  /** AI Maestro's opt-in access token (F058); sent only when set */
  accessToken?: string;
}

export interface WakerOptions {
  /** Managed agents, keyed by lowercase AMP address */
  agents: Map<string, WakeTarget>;
  intervalMs?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  log?: Logger;
}

export interface Waker {
  /** Ask for a wake of this address; ignored when the gateway does not manage it */
  request(address: string): void;
  /** Ask for a wake of every managed agent */
  requestAll(): void;
  isManaged(address: string): boolean;
  stop(): void;
}

export function createWaker(opts: WakerOptions): Waker {
  const intervalMs = opts.intervalMs ?? 10_000;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const doFetch = opts.fetch ?? fetch;
  const log = opts.log ?? console;
  const lastWakeAt = new Map<string, number>();
  const trailing = new Map<string, NodeJS.Timeout>();
  let stopped = false;

  async function fire(address: string, retried = false): Promise<void> {
    trailing.delete(address);
    lastWakeAt.set(address, Date.now());
    const target = opts.agents.get(address)!;
    const url = `${target.host.replace(/\/+$/, '')}/api/agents/${encodeURIComponent(target.agentId)}/wake`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (target.accessToken) headers.Authorization = `Bearer ${target.accessToken}`;
    try {
      const res = await doFetch(url, { method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) {
        const body = (await res.json().catch(() => ({}))) as { alreadyRunning?: unknown };
        log.log(`[wake] ${address} -> agent ${target.agentId}: ${body.alreadyRunning === true ? 'already running, nothing to do' : 'woken'}`);
        return;
      }
      log.warn(`[wake] ${address} -> agent ${target.agentId}: HTTP ${res.status}`);
      if (res.status === 404 || res.status === 410) return; // no such agent: retrying will not help
    } catch (err) {
      log.warn(`[wake] ${address} -> agent ${target.agentId} failed: ${errLine(err)}`);
    }
    // One retry per failure, through the trailing slot, so a failed last wake of a burst is not lost
    if (!retried) request(address, true);
  }

  function request(raw: string, retry = false): void {
    const address = raw.toLowerCase();
    if (!opts.agents.has(address) || trailing.has(address) || stopped) return;
    const wait = (lastWakeAt.get(address) ?? -Infinity) + intervalMs - Date.now();
    if (wait <= 0) {
      void fire(address, retry);
    } else {
      trailing.set(address, setTimeout(() => void fire(address, retry), wait));
    }
  }

  return {
    request: (address) => request(address),
    requestAll: () => { for (const address of opts.agents.keys()) request(address); },
    isManaged: (address) => opts.agents.has(address.toLowerCase()),
    stop: () => { stopped = true; for (const t of trailing.values()) clearTimeout(t); trailing.clear(); },
  };
}
