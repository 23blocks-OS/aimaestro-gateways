/**
 * One AMP message from the gateway to one internal agent (spec 3.6, 3.13): an alarm, an escalation, the postmaster
 * digest or the sent report. A signed POST /api/v1/route, payload type `notification` (no new payload type). It
 * never touches a mail transport: timers and alarms reach agents only through here.
 */

import { fetchRoute, signRoute } from './amp-sign.js';
import { clip } from './log-hygiene.js';
import type { AMPRouteRequest, GatewayConfig } from './types.js';

export interface Notice {
  /** Full AMP address */
  to: string;
  subject: string;
  message: string;
  priority: 'high' | 'normal';
  /** Structured counts and names for the agent; never a subject, a body or an outside address */
  context: Record<string, unknown>;
}

/** Throws when AI Maestro does not take it; the caller keeps the notice for the next try. */
export async function sendNotice(config: GatewayConfig, n: Notice, fetchImpl: typeof fetch = fetch): Promise<void> {
  const req: AMPRouteRequest = {
    to: n.to,
    subject: n.subject,
    priority: n.priority,
    payload: { type: 'notification', message: n.message, context: { gateway: n.context } },
  };
  const res = await fetchRoute(`${config.amp.maestroUrl}/api/v1/route`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.amp.apiKey}` },
    body: JSON.stringify(signRoute(req, config.amp)),
    signal: AbortSignal.timeout(10_000),
  }, fetchImpl);
  if (!res.ok) throw new Error(`AMP route failed (${res.status}): ${clip(await res.text().catch(() => ''), 200)}`);
}
