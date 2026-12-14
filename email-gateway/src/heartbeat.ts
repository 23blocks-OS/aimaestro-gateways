/**
 * The platform heartbeat (spec 3.13): POST <PLATFORM_URL>/companies/<COMPANY_ID>/gateway-heartbeat with no body and
 * the company's gateway token as a bearer, every `heartbeat.every`, and ONLY while the gateway is healthy. The beat
 * carries nothing, so silence is the signal: an unhealthy gateway, a dead process and a dead VM all raise the
 * platform's alarm.
 *
 * HTTPS only (node:https refuses any other scheme; the URL is checked at load too). The token is never logged and
 * never in /health. A 403 (wrong token or company id) is logged once as a configuration error; other failures once
 * per outage. Every value comes from configuration.
 */

import https from 'node:https';
import { mailHealth, type HealthInput } from './health.js';
import type { PlatformConfig } from './mail-config.js';

export interface HeartbeatResult { at: string; status: number | null; error?: string }

export interface HeartbeatDeps {
  platform: PlatformConfig;
  everyMs: number;
  log?: (line: string) => void;
  /** Tests only: the fake platform's certificate authority */
  ca?: string | Buffer;
  timeoutMs?: number;
}

/** The monitoring tick: judge the gateway by the healthy rule (spec 3.13), and beat only when it holds. */
export function beatIfHealthy(hb: Heartbeat, input: HealthInput): Promise<void> {
  return hb.tick(new Date(input.now), mailHealth(input).healthy);
}

export function heartbeatUrl(p: PlatformConfig): string {
  return `${p.url.replace(/\/+$/, '')}/companies/${encodeURIComponent(p.companyId)}/gateway-heartbeat`;
}

export class Heartbeat {
  last: HeartbeatResult | null = null;
  private lastAttemptAt: number | null = null;
  private inFlight = false;
  /** What was last logged: a 403 or an outage is logged once, not on every beat */
  private logged: string | null = null;
  private log: (line: string) => void;

  constructor(private d: HeartbeatDeps) {
    this.log = d.log ?? ((l) => console.log(l));
  }

  /** Called on every monitoring tick; sends a beat when one is due, and only while healthy. */
  async tick(now: Date, healthy: boolean): Promise<void> {
    if (!healthy) return;
    if (this.inFlight) return;
    if (this.lastAttemptAt !== null && now.getTime() - this.lastAttemptAt < this.d.everyMs) return;
    this.lastAttemptAt = now.getTime();
    this.inFlight = true;
    try {
      const status = await this.post();
      this.last = { at: now.toISOString(), status };
      if (status === 204) {
        if (this.logged) this.log('[HEARTBEAT] Platform accepts the heartbeat again');
        this.logged = null;
      } else if (status === 403) {
        this.note('403', '[HEARTBEAT] CONFIG ERROR: the platform refused the heartbeat (403): check COMPANY_ID and platform.gateway_token. Retrying at the normal rate');
      } else {
        this.note(`http-${status}`, `[HEARTBEAT] Platform answered HTTP ${status}; retrying at the normal rate`);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? 'error';
      this.last = { at: now.toISOString(), status: null, error: code };
      this.note('network', `[HEARTBEAT] Platform unreachable (${code}); retrying at the normal rate`);
    } finally {
      this.inFlight = false;
    }
  }

  private note(kind: string, line: string): void {
    if (this.logged === kind) return;
    this.logged = kind;
    this.log(line);
  }

  /** One POST with no body; resolves with the HTTP status. The token is only in the header. */
  private post(): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = https.request(heartbeatUrl(this.d.platform), {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.d.platform.token}`, 'Content-Length': '0' },
        timeout: this.d.timeoutMs ?? 10_000,
        ...(this.d.ca ? { ca: this.d.ca } : {}),
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
      req.on('error', reject);
      req.end();
    });
  }
}
