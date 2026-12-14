/**
 * Client side of the AMP tenant notification stream (spec 16, capability tenant-notify:v1).
 *
 * One WebSocket per tenant. First frame `notify.auth` with the notify key; then `notify.connected`,
 * `pending.summary` and `message.queued` events. The stream says who has mail, never what the mail
 * is, and this client never fetches, reads or acknowledges anything: it only asks the waker to wake.
 */

import { errLine, type Logger } from './log.js';
import type { Waker } from './waker.js';

export const CAPABILITY = 'tenant-notify:v1';

export interface Timing {
  /** First reconnect delay after network loss, 1008 or 1011 (16.7: near 1 s) */
  backoffBaseMs: number;
  /** Largest reconnect delay (16.7: 5 min) */
  backoffCapMs: number;
  /** Least delay after 4002 / 4029 (16.3.1: at least 60 s) */
  slowRetryMs: number;
  /** A stream connected this long resets the backoff */
  stableMs: number;
  /** Heartbeat (08: every 30 s) */
  pingMs: number;
  /** No frame (not even a pong) for this long: treat the connection as lost */
  silenceMs: number;
}

export const DEFAULT_TIMING: Timing = {
  backoffBaseMs: 1_000,
  backoffCapMs: 5 * 60_000,
  slowRetryMs: 60_000,
  stableMs: 60_000,
  pingMs: 30_000,
  silenceMs: 90_000,
};

/**
 * How long to wait before reconnecting after a close with this code, or null to stop for good.
 * `attempt` counts reconnects since the last stable connection (0 for the first).
 */
export function reconnectDelay(code: number, attempt: number, timing: Timing, random: () => number = Math.random): number | null {
  if (code === 4001) return null;
  const exp = Math.min(timing.backoffCapMs, timing.backoffBaseMs * 2 ** attempt);
  const backoff = exp / 2 + (random() * exp) / 2;
  // Up to 10% jitter above the minimum, so gateways refused together do not retry in lockstep
  if (code === 4002 || code === 4029) return Math.max(timing.slowRetryMs * (1 + random() / 10), backoff);
  return backoff;
}

/** wss://host/v1/ws from the provider's base URL (https -> wss, http -> ws). */
export function wsUrlOf(providerUrl: string): string {
  const url = new URL(providerUrl.replace(/\/+$/, '') + '/v1/ws');
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  return url.toString();
}

/** Whether the provider's /v1/info lists tenant-notify:v1. Throws when /v1/info cannot be read. */
export async function hasTenantNotify(providerUrl: string, doFetch: typeof fetch = fetch): Promise<boolean> {
  const res = await doFetch(providerUrl.replace(/\/+$/, '') + '/v1/info', { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`GET /v1/info answered HTTP ${res.status}`);
  const info = (await res.json()) as { capabilities?: unknown };
  return Array.isArray(info.capabilities) && info.capabilities.includes(CAPABILITY);
}

export interface NotifyClientOptions {
  wsUrl: string;
  /** The notify key. Sent in the first frame only; never logged. */
  key: string;
  waker: Waker;
  log?: Logger;
  timing?: Partial<Timing>;
  random?: () => number;
  /** Called once when the provider closes with 4001: the client will not reconnect. */
  onStopped?: () => void;
  /** Checked before each reconnect (16.8: never send notify.auth to a provider that does not list the capability) */
  stillCapable?: () => Promise<boolean>;
}

type Frame = { type?: unknown; data?: Record<string, unknown>; error?: unknown; message?: unknown };

function clip(value: unknown, max = 100): string {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

export class NotifyClient {
  state: 'idle' | 'connecting' | 'connected' | 'waiting' | 'stopped' = 'idle';
  private readonly timing: Timing;
  private readonly log: Logger;
  private ws?: WebSocket;
  private attempt = 0;
  private connectedAt = 0;
  private retryTimer?: NodeJS.Timeout;
  private closedByUs = false;

  constructor(private readonly opts: NotifyClientOptions) {
    this.timing = { ...DEFAULT_TIMING, ...opts.timing };
    this.log = opts.log ?? console;
  }

  start(): void {
    this.closedByUs = false;
    this.connect();
  }

  /** Close the stream and do not reconnect (shutdown). */
  stop(): void {
    this.closedByUs = true;
    clearTimeout(this.retryTimer);
    try { this.ws?.close(1000); } catch { /* already closed */ }
    this.ws = undefined;
    if (this.state !== 'stopped') this.state = 'idle';
  }

  private connect(): void {
    this.state = 'connecting';
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.opts.wsUrl);
    } catch (err) {
      this.closed(1006, errLine(err));
      return;
    }
    this.ws = ws;
    let lastFrameAt = Date.now();
    let ping: NodeJS.Timeout | undefined;
    let done = false;
    const finish = (code: number, reason: string) => {
      if (done) return;
      done = true;
      clearInterval(ping);
      if (this.ws === ws) this.ws = undefined;
      this.closed(code, reason);
    };

    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'notify.auth', token: this.opts.key }));
      ping = setInterval(() => {
        if (Date.now() - lastFrameAt > this.timing.silenceMs) {
          this.log.warn(`[notify] no frame from the provider for ${Math.round(this.timing.silenceMs / 1000)}s; dropping the connection`);
          try { ws.close(); } catch { /* ignore */ }
          finish(1006, 'silent');
          return;
        }
        ws.send(JSON.stringify({ type: 'ping' }));
      }, this.timing.pingMs);
    });
    ws.addEventListener('message', (ev) => {
      if (done) return;
      lastFrameAt = Date.now();
      this.frame(ev.data);
    });
    // An 'error' event is always followed by 'close'
    ws.addEventListener('close', (ev) => finish(ev.code, ev.reason));
  }

  private frame(raw: unknown): void {
    if (typeof raw !== 'string') return;
    let f: Frame;
    try {
      f = JSON.parse(raw);
    } catch {
      return;
    }
    if (!f || typeof f !== 'object') return;
    const data = f.data && typeof f.data === 'object' ? f.data : {};
    const { waker } = this.opts;

    switch (f.type) {
      case 'notify.connected':
        this.state = 'connected';
        this.connectedAt = Date.now();
        this.log.log(`[notify] connected: tenant ${clip(data.tenant)}, key ${clip(data.key_id)}`);
        return;

      case 'pending.summary': {
        const agents = Array.isArray(data.agents) ? data.agents : [];
        const addresses = agents
          .map((a) => (a && typeof a === 'object' ? (a as { address?: unknown }).address : undefined))
          .filter((a): a is string => typeof a === 'string');
        const managed = addresses.filter((a) => waker.isManaged(a));
        const truncated = data.truncated === true;
        this.log.log(`[notify] summary: ${addresses.length} agent(s) with mail, ${managed.length} managed here${truncated ? ', truncated: waking every managed agent' : ''}`);
        if (truncated) waker.requestAll();
        else new Set(managed.map((a) => a.toLowerCase())).forEach((a) => waker.request(a));
        return;
      }

      case 'message.queued':
        if (typeof data.to === 'string' && waker.isManaged(data.to)) waker.request(data.to);
        return;

      case 'error':
        if (f.error === 'summary_unavailable') {
          // 16.4: same as truncated with an empty list
          this.log.warn('[notify] the provider could not build the summary: waking every managed agent');
          waker.requestAll();
        } else {
          this.log.warn(`[notify] provider error: ${clip(f.error, 40)}${f.message ? ` (${clip(f.message)})` : ''}`);
        }
        return;

      default:
        return; // pong and anything this client does not know
    }
  }

  private closed(code: number, reason: string): void {
    if (this.closedByUs) return;
    if (this.connectedAt && Date.now() - this.connectedAt >= this.timing.stableMs) this.attempt = 0;
    this.connectedAt = 0;
    const delay = reconnectDelay(code, this.attempt, this.timing, this.opts.random);
    if (delay === null) {
      this.state = 'stopped';
      this.log.error(
        '[notify] STOPPED. The provider closed the stream with 4001 (unauthorized): the notify key is unknown, ' +
          'malformed or revoked. Not reconnecting with this key. Create a new notify key, store it in ' +
          'AMP_NOTIFY_KEY or AMP_NOTIFY_KEY_FILE and restart the gateway. Agents are not woken until then.',
      );
      this.opts.onStopped?.();
      return;
    }
    this.attempt++;
    this.state = 'waiting';
    this.log.warn(`[notify] stream closed (${code}${reason ? ` ${clip(reason, 60)}` : ''}); reconnecting in ${Math.round(delay / 1000)}s`);
    if (code === 4002) {
      this.log.warn('[notify] 4002 stream_limit: the tenant has its maximum of streams open. If this repeats and no other gateway of yours holds this key, assume the key is stolen and rotate it.');
    }
    this.retryTimer = setTimeout(() => void this.reconnect(), delay);
  }

  private async reconnect(): Promise<void> {
    if (this.opts.stillCapable) {
      let capable: boolean;
      try {
        capable = await this.opts.stillCapable();
      } catch (err) {
        if (this.closedByUs) return;
        this.log.warn(`[notify] cannot read /v1/info: ${errLine(err)}`);
        this.closed(1006, '');
        return;
      }
      if (this.closedByUs) return;
      if (!capable) {
        this.log.error(`[notify] the provider no longer lists ${CAPABILITY} in /v1/info; not connecting`);
        this.closed(4029, 'capability missing'); // same wait as a refused sign-in: at least the slow delay
        return;
      }
    }
    this.connect();
  }
}
