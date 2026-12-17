/**
 * Wakes AI Maestro agents. Per wake: POST {host}/api/agents/{id}/amp/fetch with an empty body, so the host
 * pulls the agent's outside mail now and announces it, for sleeping and running agents alike. On 400 (a remote,
 * VM agent) or {scheduled: false} (host pull off, agent switched off or paused) it then POSTs .../wake.
 *
 * Both calls are content-free (no subject, sender or body: the gateway never has them) and never
 * mark anything read. The gateway never sends `provider`: its provider name need not match the registration's.
 *
 * Coalescing: at most one wake per agent per interval (default 10 s). A request inside the
 * interval schedules one trailing wake at the end of it, so the last message of a burst is
 * never dropped.
 */

import { errLine, type Logger } from './log.js';

const PULL_OFF_LOG_MS = 60 * 60_000;

export interface WakeTarget {
  /** AI Maestro base URL, e.g. https://maestro.example.com (plain http only inside the local network) */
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
  const pullOffLoggedAt = new Map<string, number>();
  let stopped = false;

  async function post(target: WakeTarget, route: string): Promise<Response> {
    const url = `${target.host.replace(/\/+$/, '')}/api/agents/${encodeURIComponent(target.agentId)}/${route}`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (target.accessToken) headers.Authorization = `Bearer ${target.accessToken}`;
    // An AI Maestro host never redirects a wake: following one would send the POST (and the token) elsewhere
    return doFetch(url, { method: 'POST', headers, body: '{}', redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  }

  /** true when done (or retrying cannot help), false when it should be retried */
  async function tryOnce(address: string, target: WakeTarget): Promise<boolean> {
    const who = `${address} -> agent ${target.agentId}`;
    const fetched = await post(target, 'amp/fetch');
    if (fetched.ok) {
      const body = (await fetched.json().catch(() => ({}))) as { scheduled?: unknown };
      if (body.scheduled === true) {
        log.log(`[wake] ${who}: mail fetch scheduled`);
        return true;
      }
      const last = pullOffLoggedAt.get(address) ?? -Infinity;
      if (Date.now() - last >= PULL_OFF_LOG_MS) {
        pullOffLoggedAt.set(address, Date.now());
        log.warn(`[wake] ${who}: host pull is off for this agent (AIM_EXTERNAL_PULL / profile switch)`);
      }
    } else if (fetched.status === 404 || fetched.status === 410) {
      log.warn(`[wake] ${who}: HTTP ${fetched.status}`);
      return true; // no such agent: retrying will not help
    } else if (fetched.status !== 400) {
      log.warn(`[wake] ${who}: fetch HTTP ${fetched.status}`);
      return false;
    }
    // 400 = a remote (VM) agent, which pulls on its own machine after every wake; scheduled:false still wakes a sleeper
    const res = await post(target, 'wake');
    if (res.ok) {
      const body = (await res.json().catch(() => ({}))) as { alreadyRunning?: unknown };
      log.log(`[wake] ${who}: ${body.alreadyRunning === true ? 'already running, nothing to do' : 'woken'}`);
      return true;
    }
    log.warn(`[wake] ${who}: HTTP ${res.status}`);
    return res.status === 404 || res.status === 410;
  }

  async function fire(address: string, retried = false): Promise<void> {
    trailing.delete(address);
    lastWakeAt.set(address, Date.now());
    const target = opts.agents.get(address)!;
    let done = false;
    try {
      done = await tryOnce(address, target);
    } catch (err) {
      log.warn(`[wake] ${address} -> agent ${target.agentId} failed: ${errLine(err)}`);
    }
    // One retry per failure, through the trailing slot, so a failed last wake of a burst is not lost
    if (!done && !retried) request(address, true);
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
