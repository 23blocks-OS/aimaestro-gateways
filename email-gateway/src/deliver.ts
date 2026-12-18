/**
 * Deliver one InboundEmail to one agent: content security, attachment storage, the AMP payload,
 * and one signed POST /api/v1/route. Shared by the Mandrill webhook and the IMAP poller.
 */

import fs from 'fs';
import path from 'path';
import { randomUUID, createHash } from 'crypto';
import { cleanHeaderText, neutralize, sanitizeEmail, type SecurityConfig, type TrustResult } from './content-security.js';
import { inspectAttachment } from './attachment-type.js';
import { logEvent } from './api/activity-log.js';
import { safeSegment } from './safe-path.js';
import { errLine, clip } from './log-hygiene.js';
import { fetchRoute, signRoute } from './amp-sign.js';
import { AMP_MAX_ATTACHMENTS, AMP_MAX_ATTACHMENT_BYTES, AMP_MAX_TOTAL_BYTES, uploadAttachment, type AmpAttachment } from './amp-attachments.js';
import { domainOf, plainMessageId, referenceIds, trimReferences, type InboundAttachment, type InboundEmail } from './inbound-email.js';
import type { RouteResult } from './router.js';
import type { AMPRouteRequest, AMPRouteResponse, GatewayConfig } from './types.js';

export interface SavedAttachment {
  name: string;
  type: string;
  size: number;
  path: string;
  /** Why this file went to quarantine/ when the rest of the mail did not (its type, spec 3.12) */
  quarantined?: string;
  /** G10: the AMP attachment id when the file is carried with the message */
  amp?: string;
}

/**
 * AI Maestro refuses a route request whose Content-Length is over 1 MiB (agents-web services/amp-service.ts,
 * MAX_PAYLOAD_SIZE, 413 payload_too_large). A request is built to stay this far under it.
 */
export const ROUTE_MAX_BYTES = 1024 * 1024;
export const ROUTE_BUDGET_BYTES = ROUTE_MAX_BYTES - 4096;
const BODY_CUT_MARK = '\n[... cut here to fit the AI Maestro message size limit; read the whole mail in the mailbox]';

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

  // Only the gateway's user reads the sender's files: folders 0700, files 0600 (also the folders made on the way)
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });

  const saved: SavedAttachment[] = [];
  // The metadata file's name is taken: an attachment never overwrites it
  const used = new Set<string>(['_metadata.json']);

  for (const att of attachments) {
    if (att.dropped) continue;
    // A file name is at most 255 bytes: the sender's name is cut well below that
    // (cut first, then made safe: a cut must not leave a leading dot, a hidden file)
    const base = safeSegment(safeSegment(String(att.name).replace(/@/g, '_'), 'attachment').slice(-120), 'attachment');
    // Two attachments with one name must not overwrite each other (names compared in lower case: a case-insensitive
    // disk holds "A.pdf" and "a.pdf" in one file), and nothing already on disk is ever replaced or followed (a link)
    let filePath = '';
    for (let i = 1; !filePath; i++) {
      const safeName = i === 1 ? base : `${i}-${base}`;
      if (used.has(safeName.toLowerCase())) continue;
      used.add(safeName.toLowerCase());
      const candidate = path.join(dir, safeName);
      try {
        if (att.stagedPath) {
          await fs.promises.copyFile(att.stagedPath, candidate, fs.constants.COPYFILE_EXCL);
          await fs.promises.chmod(candidate, 0o600);
        } else {
          await fs.promises.writeFile(candidate, att.content ?? Buffer.alloc(0), { mode: 0o600, flag: 'wx' });
        }
        filePath = candidate;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }

    saved.push({ name: att.name, type: att.type, size: att.size, path: filePath });
  }
  // The file name is the sender's text: the log gets a count and a size only
  console.log(`  ${saved.length} attachment(s) saved, ${saved.reduce((n, a) => n + a.size, 0)} bytes -> ${folder}/`);

  const metadata = {
    savedAt: now.toISOString(),
    agent: agentName,
    folder,
    files: saved.map((s) => ({ name: s.name, type: s.type, size: s.size })),
  };
  await fs.promises.writeFile(path.join(dir, '_metadata.json'), JSON.stringify(metadata, null, 2), { mode: 0o600, flag: 'wx' });

  return saved;
}

/** What the activity log may hold, on both transports: never a subject or an outside address (the sender's domain only). */
function logFields(email: InboundEmail): Record<string, unknown> {
  return { from: domainOf(email.from), to: email.alias, tenant: email.tenant, mailbox: email.mailbox, uid: email.uid };
}

/** The AMP route request for this mail and this agent (pure: no files, no network). */
export function buildRouteRequest(
  email: InboundEmail,
  target: RouteResult,
  sanitized: ReturnType<typeof sanitizeEmail>,
  savedAttachments: SavedAttachment[],
  ctx: { bridgeAgent: string; deliveryId: string; now: Date; cutToFit?: boolean; ampAttachments?: AmpAttachment[] },
): AMPRouteRequest {
  const hasSecurityFlags = sanitized.flags.length > 0;
  const kept = email.attachments.filter((a) => !a.dropped);
  const dropped = email.attachments.filter((a) => a.dropped);
  const attachmentCount = email.attachments.length;
  const nowIso = ctx.now.toISOString();
  // Header text the sender wrote: one line, capped (spec 3.12); the subject is also marked unless from an operator
  const fromName = sanitized.fromName;
  const external = sanitized.trust.level !== 'operator';
  const fromAddress = email.from || 'no valid sender address';
  let message = `New email from ${fromName || ''} <${fromAddress}>\nTo: ${email.alias}\nSubject: ${sanitized.subject}`;
  if (email.bodyTimedOut) message += '\n[The message body could not be read on several polls: only its headers were read. Open it in the mailbox to read the rest.]';
  else if (email.headersOnly) message += '\n[Message too large: only its headers were read. Open it in the mailbox to read the rest.]';
  if (ctx.cutToFit) message += '\n[Body cut to fit the AI Maestro message size limit. Open the mail in the mailbox to read the rest.]';
  if (dropped.length > 0) message += `\n[${dropped.length} attachment(s) not saved: over the size or count limit]`;
  const quarantined = savedAttachments.filter((a) => a.quarantined).length;
  if (quarantined > 0) message += `\n[${quarantined} attachment(s) put in quarantine by their type]`;
  const carried = savedAttachments.filter((a) => a.amp).length;
  if (carried > 0) message += `\n[${carried} attachment(s) carried with this message as AMP attachments]`;
  if (savedAttachments.length > carried) {
    message += `\n[${savedAttachments.length - carried} attachment(s) saved only on the email gateway's host: an agent on another host cannot open them]`;
  }

  const req: AMPRouteRequest = {
    to: target.agentAddress,
    // An outside sender's display name is never in the one-line subject an inbox list shows: only its address
    subject: `[EMAIL]${external ? '[external]' : ''} From: ${(!external && fromName) || fromAddress} - ${neutralize(cleanHeaderText(email.subject))}`,
    priority: target.urgent ? 'high' : 'normal',
    payload: {
      type: 'notification',
      message,
      context: {
        channel: {
          type: 'email',
          transport: email.transport,
          sender: email.from,
          sender_name: fromName,
          recipient: email.alias,
          bridge_agent: ctx.bridgeAgent,
          received_at: nowIso,
        },
        email: {
          from: email.from,
          fromName,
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
            name: neutralize(cleanHeaderText(a.name)),
            type: a.type,
            size: a.size,
            path: a.path,
            quarantined: a.quarantined,
            // G10: amp = in payload.attachments (any host); local = the path above only (the gateway's host)
            via: a.amp ? 'amp' : 'local',
            ampId: a.amp,
          })) : undefined,
          attachmentsNotSaved: dropped.length > 0
            ? dropped.map((a) => ({ name: neutralize(cleanHeaderText(a.name)), size: a.size, reason: a.dropped }))
            : undefined,
          attachmentsFailed: kept.length > 0 && savedAttachments.length === 0 ? true : undefined,
          headersOnly: email.headersOnly || undefined,
          bodyTimedOut: email.bodyTimedOut || undefined,
          truncated: email.truncated || ctx.cutToFit || undefined,
          copy: email.copy || undefined,
          messageId: plainMessageId(email.messageId),
          inReplyTo: plainMessageId(email.inReplyTo),
          // G11: pass it back as emailReply.references; the gateway adds this mail's messageId to the chain
          references: trimReferences(referenceIds(email.references).ids).join(' ') || null,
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
  if (ctx.ampAttachments?.length) req.payload.attachments = ctx.ampAttachments;
  return req;
}

/**
 * G10: upload the saved files AI Maestro may carry (not quarantined, within the AMP limits) and mark each with its
 * AMP id. A file that is not uploaded stays a local path only; the delivery never fails for it.
 */
async function carryAttachments(config: GatewayConfig, saved: SavedAttachment[], fetchImpl?: typeof fetch): Promise<AmpAttachment[]> {
  const out: AmpAttachment[] = [];
  let total = 0;
  let unavailable = false;
  for (const s of saved) {
    // Quarantined files are for a person to look at: they never leave the gateway's host
    if (s.quarantined || unavailable || out.length >= AMP_MAX_ATTACHMENTS) continue;
    if (s.size > AMP_MAX_ATTACHMENT_BYTES || total + s.size > AMP_MAX_TOTAL_BYTES) continue;
    try {
      const a = await uploadAttachment(config, s, fetchImpl);
      out.push(a);
      total += a.size;
      s.amp = a.id;
    } catch (err) {
      // The file name is the sender's text: never logged
      console.warn(`  AMP attachment upload failed, kept as a local path: ${errLine(err)}`);
      // No attachment API, the key refused, or AI Maestro not answering: the rest of this mail would fail the same way
      const e = err as Error;
      if (/answered (401|403|404)\b/.test(e.message) || e.name === 'TimeoutError' || e.name === 'AbortError' || e.name === 'TypeError') unavailable = true;
    }
  }
  if (saved.length > 0) console.log(`  attachments: ${out.length} carried by AMP, ${saved.length - out.length} local path only`);
  return out;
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
  const sanitize = (e: InboundEmail) => sanitizeEmail(
    { from_email: e.from, from_name: e.fromName ?? undefined, subject: e.subject, text: e.textBody ?? undefined, html: e.htmlBody ?? undefined, attachment_names: e.attachments.map((a) => a.name) },
    deps.securityConfig,
    { spf: e.auth.spf as any, dkim: e.auth.dkim === null ? undefined : { valid: e.auth.dkim }, dmarc: e.auth.dmarc as any },
    trustOverride,
  );
  const sanitized = sanitize(email);
  const hasSecurityFlags = sanitized.flags.length > 0;

  if (hasSecurityFlags) {
    console.log(`  [SECURITY] ${sanitized.flags.length} injection pattern(s) flagged (trust: ${sanitized.trust.level})`);
    for (const flag of sanitized.flags) {
      // IMAP logs carry no mail text: the category only
      console.log(`    - ${flag.category}`);
    }
    logEvent('security', `Injection patterns flagged in email from ${domainOf(email.from)}`, {
      ...logFields(email),
      securityFlags: sanitized.flags.map((f) => f.category),
    });
  } else if (sanitized.trust.level !== 'operator') {
    console.log(`  [SECURITY] Content wrapped (trust: ${sanitized.trust.level})`);
  }

  const savedAttachments: SavedAttachment[] = [];
  let mailQuarantined = false;
  const kept = email.attachments.filter((a) => !a.dropped);
  if (kept.length > 0) {
    // The sender writes the Message-ID: a long one is cut and keeps a hash, so it never fails the path. Each delivery
    // gets its own folder: another mail with the same Message-ID (anyone in the thread has it) never touches these files
    const rawId = String(email.messageId || `${now.getTime()}`);
    const safeId = safeSegment(rawId.replace(/[<>]/g, ''), `${now.getTime()}`);
    const idPart = safeId.length <= 100 ? safeId : `${safeId.slice(0, 80)}-${createHash('sha256').update(rawId).digest('hex').slice(0, 16)}`;
    const msgId = `${idPart}-${deliveryId.slice(0, 8)}`;
    // The whole mail: a flagged injection scan or the spam folder; else each file by its type (magic bytes)
    const mailQuarantine = hasSecurityFlags ? 'injection patterns in the text' : email.spamFolder ? 'from the spam folder' : null;
    mailQuarantined = mailQuarantine !== null;
    try {
      const checked = await Promise.all(kept.map(async (a) => {
        const v = await inspectAttachment(a);
        return { ...a, type: v.type, why: mailQuarantine ? null : v.quarantine };
      }));
      const inbox = checked.filter((a) => !a.why);
      const byType = checked.filter((a) => a.why);
      if (inbox.length > 0) savedAttachments.push(...await saveAttachments(config.storage.attachmentsPath, target.agentName, msgId, inbox, mailQuarantine !== null, now));
      if (byType.length > 0) {
        const saved = await saveAttachments(config.storage.attachmentsPath, target.agentName, msgId, byType, true, now);
        savedAttachments.push(...saved.map((s, i) => ({ ...s, quarantined: byType[i].why! })));
        console.log(`  [SECURITY] ${byType.length} attachment(s) put in quarantine by their type`);
      }
    } catch (err) {
      console.error(`  Failed to save attachments: ${errLine(err)}`);
      logEvent('error', imap ? `Failed to save attachments (${email.mailbox} UID ${email.uid})` : `Failed to save attachments (from ${domainOf(email.from)})`, { error: (err as Error).message });
    }
  }

  // G10: a whole mail in quarantine keeps every file on this host
  const ampAttachments = mailQuarantined ? [] : await carryAttachments(config, savedAttachments, deps.fetchImpl);

  // AI Maestro refuses a request over 1 MiB: cut the longer body (never the wrapping) until it fits, with a marker
  const ctx = { bridgeAgent: config.amp.agentAddress, deliveryId, now, cutToFit: false, ampAttachments };
  const encode = (s: ReturnType<typeof sanitizeEmail>) => JSON.stringify(signRoute(buildRouteRequest(email, target, s, savedAttachments, ctx), config.amp));
  let body = encode(sanitized);
  let fitted = email;
  for (let i = 0; Buffer.byteLength(body) > ROUTE_BUDGET_BYTES; i++) {
    const over = Buffer.byteLength(body) - ROUTE_BUDGET_BYTES;
    const key = (fitted.htmlBody?.length ?? 0) >= (fitted.textBody?.length ?? 0) ? 'htmlBody' : 'textBody';
    const cur = fitted[key];
    if (!cur || i >= 8) throw new Error(`route request is ${Buffer.byteLength(body)} bytes, over the AI Maestro limit of ${ROUTE_MAX_BYTES} even with the bodies cut`);
    // The longest prefix whose own JSON bytes (escapes, UTF-8) fit: measured, not averaged, so an uneven body converges
    const jsonBytes = (t: string) => Buffer.byteLength(JSON.stringify(t));
    const budget = jsonBytes(cur) - over - jsonBytes(BODY_CUT_MARK) - 64;
    let lo = 0;
    let hi = cur.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (jsonBytes(cur.slice(0, mid)) <= budget) lo = mid; else hi = mid - 1;
    }
    let keep = lo;
    if (keep > 0 && /[\ud800-\udbff]/.test(cur[keep - 1])) keep--;
    fitted = { ...fitted, [key]: keep > 0 ? cur.slice(0, keep) + BODY_CUT_MARK : null };
    ctx.cutToFit = true;
    body = encode(sanitize(fitted));
  }
  if (ctx.cutToFit) console.log(`  Body cut to fit the AI Maestro message size limit (${Buffer.byteLength(body)} bytes sent)`);

  const result = await postRoute(body, deps);
  if (config.debug) {
    console.log(`  AMP message ID: ${result.id || 'unknown'}`);
  }

  logEvent('inbound', `Email routed via AMP: ${domainOf(email.from)} -> ${target.displayName}`, {
    ...logFields(email),
    ampMessageId: result.id,
    deliveryStatus: result.status,
  });

  return { ampMessageId: result.id, deliveryId, status: result.status };
}

/** One signed POST /api/v1/route. Throws when AI Maestro does not take it. */
async function postRoute(body: string, deps: DeliverDeps): Promise<AMPRouteResponse> {
  const { config } = deps;
  const response = await fetchRoute(`${config.amp.maestroUrl}/api/v1/route`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${config.amp.apiKey}`,
    },
    body,
    signal: AbortSignal.timeout(10000),
  }, deps.fetchImpl);

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`AMP route failed (${response.status}): ${clip(text, 200)}`);
  }
  return await response.json() as AMPRouteResponse;
}

/**
 * A bounce or a complaint, for the mailbox's alert agents (spec 3.4.2): taken from the report's headers only.
 * Never the report's subject or body; it can be forged, so it is information only.
 */
export interface ReportAlert {
  kind: 'bounce' | 'complaint';
  tenant: string;
  mailbox: string;
  folder: string;
  uid: number;
  /** The company alias it was sent to, or '' when it matched none */
  alias: string;
  /** The domain of the report's From (the reporting server, as it claims) */
  reporterDomain: string;
  /** Domains of X-Failed-Recipients, at most 10 */
  failedDomains: string[];
}

/** The route request for one alert (pure). */
export function buildAlertRequest(a: ReportAlert, target: RouteResult, ctx: { bridgeAgent: string; deliveryId: string; now: Date }): AMPRouteRequest {
  const what = a.kind === 'bounce' ? 'A bounce (delivery failure report)' : 'A complaint (spam feedback report)';
  const failed = a.failedDomains.length > 0 ? ` Failed recipient domains: ${a.failedDomains.join(', ')}.` : '';
  return {
    to: target.agentAddress,
    subject: `[EMAIL-${a.kind.toUpperCase()}] ${a.mailbox}: ${a.alias || 'no alias'}`,
    priority: 'normal',
    payload: {
      type: 'notification',
      message: `${what} arrived in mailbox ${a.mailbox}, folder ${a.folder}, UID ${a.uid}, for ${a.alias || 'no configured alias'}. ` +
        `Reported by ${a.reporterDomain}.${failed} Reports can be forged: this is information only. Read the report in the mailbox if you need more.`,
      context: {
        channel: { type: 'email', transport: 'imap', bridge_agent: ctx.bridgeAgent, received_at: ctx.now.toISOString() },
        emailReport: {
          kind: a.kind, tenant: a.tenant, mailbox: a.mailbox, folder: a.folder, uid: a.uid, alias: a.alias || undefined,
          reporterDomain: a.reporterDomain, failedRecipientDomains: a.failedDomains, deliveryId: ctx.deliveryId,
        },
      },
    },
  };
}

/** Send one alert to one agent. Throws when AI Maestro does not take it (the caller retries the mail). */
export async function deliverAlert(a: ReportAlert, target: RouteResult, deps: DeliverDeps): Promise<DeliverResult> {
  const deliveryId = randomUUID();
  const now = deps.now?.() ?? new Date();
  const req = buildAlertRequest(a, target, { bridgeAgent: deps.config.amp.agentAddress, deliveryId, now });
  const result = await postRoute(JSON.stringify(signRoute(req, deps.config.amp)), deps);
  logEvent('inbound', `Email ${a.kind} alert routed via AMP -> ${target.displayName}`, { to: a.alias, tenant: a.tenant, ampMessageId: result.id });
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
      logEvent('error', `Failed to forward email from ${domainOf(email.from)}`, {
        ...logFields(email),
        error: errLine(err),
      });
    }
  }
  return out;
}
