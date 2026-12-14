/**
 * Deliver one InboundEmail to one agent: content security, attachment storage, the AMP payload,
 * and one signed POST /api/v1/route. Shared by the Mandrill webhook and the IMAP poller.
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { sanitizeEmail, type SecurityConfig, type TrustResult } from './content-security.js';
import { logEvent } from './api/activity-log.js';
import { safeSegment } from './safe-path.js';
import { errLine, clip } from './log-hygiene.js';
import { fetchRoute, signRoute } from './amp-sign.js';
import { domainOf, type InboundAttachment, type InboundEmail } from './inbound-email.js';
import type { RouteResult } from './router.js';
import type { AMPRouteRequest, AMPRouteResponse, GatewayConfig } from './types.js';

export interface SavedAttachment {
  name: string;
  type: string;
  size: number;
  path: string;
}

export interface DeliverDeps {
  config: GatewayConfig;
  securityConfig: SecurityConfig;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export interface DeliverResult {
  ampMessageId: string | undefined;
  deliveryId: string;
  status: string | undefined;
}

/**
 * Save the attachments under {attachmentsPath}/{agent}/{inbox|quarantine}/{date}/{msgId}/.
 * Staged files (IMAP) are copied, never read into memory; the stager removes its own copy.
 */
export async function saveAttachments(
  basePath: string,
  agentName: string,
  msgId: string,
  attachments: InboundAttachment[],
  quarantine: boolean,
  now: Date,
): Promise<SavedAttachment[]> {
  const date = now.toISOString().slice(0, 10);
  const folder = quarantine ? 'quarantine' : 'inbox';
  const dir = path.join(basePath, safeSegment(agentName, 'agent'), folder, date, msgId);

  await fs.promises.mkdir(dir, { recursive: true });

  const saved: SavedAttachment[] = [];
  const used = new Set<string>();

  for (const att of attachments) {
    if (att.dropped) continue;
    let safeName = safeSegment(String(att.name).replace(/@/g, '_'), 'attachment');
    // Two attachments with one name must not overwrite each other
    for (let i = 2; used.has(safeName); i++) safeName = `${i}-${safeSegment(String(att.name).replace(/@/g, '_'), 'attachment')}`;
    used.add(safeName);
    const filePath = path.join(dir, safeName);

    if (att.stagedPath) {
      await fs.promises.copyFile(att.stagedPath, filePath);
    } else {
      await fs.promises.writeFile(filePath, att.content ?? Buffer.alloc(0));
    }

    saved.push({ name: att.name, type: att.type, size: att.size, path: filePath });
    console.log(`  Attachment saved: ${safeName} (${att.size} bytes) -> ${folder}/`);
  }

  const metadata = {
    savedAt: now.toISOString(),
    agent: agentName,
    folder,
    files: saved.map((s) => ({ name: s.name, type: s.type, size: s.size })),
  };
  await fs.promises.writeFile(path.join(dir, '_metadata.json'), JSON.stringify(metadata, null, 2));

  return saved;
}

/** What the activity log may hold: Mandrill keeps today's fields; IMAP never logs a subject or an outside address. */
function logFields(email: InboundEmail): Record<string, unknown> {
  if (email.transport === 'mandrill') return { from: email.from, to: email.alias, subject: email.subject, tenant: email.tenant };
  return { from: domainOf(email.from), to: email.alias, tenant: email.tenant, mailbox: email.mailbox, uid: email.uid };
}

/** The AMP route request for this mail and this agent (pure: no files, no network). */
export function buildRouteRequest(
  email: InboundEmail,
  target: RouteResult,
  sanitized: ReturnType<typeof sanitizeEmail>,
  savedAttachments: SavedAttachment[],
  ctx: { bridgeAgent: string; deliveryId: string; now: Date },
): AMPRouteRequest {
  const hasSecurityFlags = sanitized.flags.length > 0;
  const kept = email.attachments.filter((a) => !a.dropped);
  const dropped = email.attachments.filter((a) => a.dropped);
  const attachmentCount = email.attachments.length;
  const nowIso = ctx.now.toISOString();
  let message = `New email from ${email.fromName || ''} <${email.from}>\nTo: ${email.alias}\nSubject: ${email.subject}`;
  if (email.headersOnly) message += '\n[Message too large: only its headers were read. Open it in the mailbox to read the rest.]';
  if (dropped.length > 0) message += `\n[${dropped.length} attachment(s) not saved: over the size or count limit]`;

  return {
    to: target.agentAddress,
    subject: `[EMAIL] From: ${email.fromName || email.from} - ${email.subject}`,
    priority: target.urgent ? 'high' : 'normal',
    payload: {
      type: 'notification',
      message,
      context: {
        channel: {
          type: 'email',
          transport: email.transport,
          sender: email.from,
          sender_name: email.fromName,
          recipient: email.alias,
          bridge_agent: ctx.bridgeAgent,
          received_at: nowIso,
        },
        email: {
          from: email.from,
          fromName: email.fromName,
          to: email.alias,
          alias: email.alias,
          mailbox: email.mailbox,
          folder: email.folder,
          uid: email.uid,
          deliveryId: ctx.deliveryId,
          subject: sanitized.subject,
          textBody: sanitized.textBody,
          htmlBody: sanitized.htmlBody,
          tenant: email.tenant,
          hasAttachments: attachmentCount > 0,
          attachmentCount,
          attachments: savedAttachments.length > 0 ? savedAttachments.map((a) => ({
            name: a.name,
            type: a.type,
            size: a.size,
            path: a.path,
          })) : undefined,
          attachmentsNotSaved: dropped.length > 0
            ? dropped.map((a) => ({ name: a.name, size: a.size, reason: a.dropped }))
            : undefined,
          attachmentsFailed: kept.length > 0 && savedAttachments.length === 0 ? true : undefined,
          headersOnly: email.headersOnly || undefined,
          truncated: email.truncated || undefined,
          copy: email.copy || undefined,
          messageId: email.messageId,
          inReplyTo: email.inReplyTo,
        },
        security: {
          trust: sanitized.trust.level,
          trustReason: sanitized.trust.reason,
          source: 'email',
          scanned: true,
          injection_flags: hasSecurityFlags ? sanitized.flags.map((f) => f.category) : [],
          scanned_at: nowIso,
          spam_score: email.spamScore,
          auth: { spf: email.auth.spf, dkim: email.auth.dkim, dmarc: email.auth.dmarc },
          spam_folder: email.spamFolder || undefined,
        },
      },
    },
  };
}

/**
 * Deliver one mail to one agent. Throws when AI Maestro does not take it (the caller keeps the mail
 * for a retry). A spoofed mail never gets here: the caller quarantines it.
 */
export async function deliverInbound(email: InboundEmail, target: RouteResult, deps: DeliverDeps): Promise<DeliverResult> {
  if (email.trust === 'spoofed') throw new Error('refusing to deliver a spoofed mail');
  const { config } = deps;
  const now = deps.now?.() ?? new Date();
  const deliveryId = randomUUID();
  const imap = email.transport === 'imap';

  // Spam-folder mail is never trusted, whoever it claims to be from
  const trustOverride: TrustResult | undefined = imap || email.spamFolder
    ? { level: email.spamFolder ? 'external' : email.trust, reason: email.spamFolder ? 'delivered from the spam folder' : email.trustReason }
    : undefined;
  const sanitized = sanitizeEmail(
    { from_email: email.from, from_name: email.fromName ?? undefined, subject: email.subject, text: email.textBody ?? undefined, html: email.htmlBody ?? undefined },
    deps.securityConfig,
    { spf: email.auth.spf as any, dkim: email.auth.dkim === null ? undefined : { valid: email.auth.dkim }, dmarc: email.auth.dmarc as any },
    trustOverride,
  );
  const hasSecurityFlags = sanitized.flags.length > 0;

  if (hasSecurityFlags) {
    console.log(`  [SECURITY] ${sanitized.flags.length} injection pattern(s) flagged (trust: ${sanitized.trust.level})`);
    for (const flag of sanitized.flags) {
      // IMAP logs carry no mail text: the category only
      console.log(imap ? `    - ${flag.category}` : `    - ${flag.category}: "${clip(flag.match, 80)}"`);
    }
    logEvent('security', imap ? `Injection patterns flagged in email from ${domainOf(email.from)}` : `Injection patterns flagged in email from ${email.from}`, {
      ...logFields(email),
      securityFlags: sanitized.flags.map((f) => (imap ? f.category : `${f.category}: ${f.match}`)),
    });
  } else if (sanitized.trust.level !== 'operator') {
    console.log(`  [SECURITY] Content wrapped (trust: ${sanitized.trust.level})`);
  }

  let savedAttachments: SavedAttachment[] = [];
  if (email.attachments.some((a) => !a.dropped)) {
    const msgId = safeSegment(String(email.messageId || `${now.getTime()}`).replace(/[<>]/g, ''), `${now.getTime()}`);
    const quarantine = hasSecurityFlags || email.spamFolder === true;
    try {
      savedAttachments = await saveAttachments(config.storage.attachmentsPath, target.displayName, msgId, email.attachments, quarantine, now);
      console.log(`  Saved ${savedAttachments.length} attachment(s) to ${quarantine ? 'quarantine' : 'inbox'}`);
    } catch (err) {
      console.error(`  Failed to save attachments: ${errLine(err)}`);
      logEvent('error', imap ? `Failed to save attachments (${email.mailbox} UID ${email.uid})` : `Failed to save attachments for ${email.from}`, { error: (err as Error).message });
    }
  }

  const ampRequest = buildRouteRequest(email, target, sanitized, savedAttachments, { bridgeAgent: config.amp.agentAddress, deliveryId, now });

  const response = await fetchRoute(`${config.amp.maestroUrl}/api/v1/route`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${config.amp.apiKey}`,
    },
    body: JSON.stringify(signRoute(ampRequest, config.amp)),
    signal: AbortSignal.timeout(10000),
  }, deps.fetchImpl);

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`AMP route failed (${response.status}): ${clip(body, 200)}`);
  }

  const result = await response.json() as AMPRouteResponse;
  if (config.debug) {
    console.log(`  AMP message ID: ${result.id || 'unknown'}`);
  }

  logEvent('inbound', imap
    ? `Email routed via AMP: ${domainOf(email.from)} -> ${target.displayName}`
    : `Email routed via AMP: ${email.from} -> ${target.displayName}`, {
    ...logFields(email),
    ampMessageId: result.id,
    deliveryStatus: result.status,
  });

  return { ampMessageId: result.id, deliveryId, status: result.status };
}

/**
 * One Mandrill event to every agent it routes to. Mandrill retries a webhook not answered in time,
 * so an event already forwarded (or in flight) is skipped. One dedupe key per agent when the alias
 * is copied to several, so a retry reaches only the agents that failed.
 */
export async function deliverMandrillEvent(
  eventId: string,
  email: InboundEmail,
  targets: RouteResult[],
  dedup: { claim(id: string): boolean; markDone(id: string): void; release(id: string): void },
  deliver: (route: RouteResult) => Promise<unknown>,
): Promise<{ delivered: number; failed: number; duplicates: number }> {
  const out = { delivered: 0, failed: 0, duplicates: 0 };
  for (const route of targets) {
    const key = !eventId ? '' : targets.length === 1 ? eventId : `${eventId}|${route.agentAddress}`;
    if (key && !dedup.claim(key)) {
      console.log(`  Duplicate Mandrill event ${clip(eventId, 40)} skipped for ${route.agentAddress}`);
      out.duplicates++;
      continue;
    }
    try {
      await deliver(route);
      if (key) dedup.markDone(key);
      console.log(`  Forwarded to ${route.agentAddress} (${route.matchType}) via AMP`);
      out.delivered++;
    } catch (err) {
      if (key) dedup.release(key);
      out.failed++;
      console.error(`  Failed to forward via AMP: ${errLine(err)}`);
      logEvent('error', `Failed to forward email from ${email.from}`, {
        from: email.from,
        to: email.alias,
        subject: email.subject,
        tenant: email.tenant,
        error: (err as Error).message,
      });
    }
  }
  return out;
}
