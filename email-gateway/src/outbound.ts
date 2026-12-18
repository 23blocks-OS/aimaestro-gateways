/**
 * Outbound Email - Mandrill or SMTP send-as + AMP Filesystem Inbox Polling
 *
 * Scans the gateway's AMP filesystem inbox for outbound email requests,
 * checks them (header injection, addresses, size, may this agent send as `from`),
 * then sends them by SMTP when `from` is a send-as alias and MAIL_SMTP_MODE is live,
 * otherwise via the Mandrill transactional API.
 * Every request is answered with [EMAIL-SENT] or [EMAIL-FAILED] via AMP route.
 *
 * Message format expected from agents (in AMP envelope payload):
 * {
 *   type: "emailReply",
 *   message: "Human-readable description",
 *   context: {
 *     emailReply: {
 *       from: "agent@tenant.example.com",
 *       fromName: "Agent Name",
 *       to: "recipient@example.com",
 *       subject: "Re: Original Subject",
 *       body: "The reply text",
 *       html: "<p>HTML body</p>" (optional),
 *       inReplyTo: "<message-id>" (optional),
 *       references: "<id> <id>" (optional: the replied-to mail's references as delivered; the gateway adds inReplyTo),
 *       cc: "cc@example.com" (optional),
 *       bcc: "bcc@example.com" (optional),
 *       attachments: [{ type: "...", name: "...", content: "base64..." }] (optional)
 *     }
 *   },
 *   attachments: [ AMP attachment objects ] (optional, G10: fetched by reference, see amp-attachments.ts)
 * }
 */

import { errLine, errLineWithout, logOnce } from './log-hygiene.js';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { GatewayConfig, AMPMessage, AMPRouteRequest } from './types.js';
import { logEvent } from './api/activity-log.js';
import { fetchRoute, signRoute } from './amp-sign.js';
import { buildAddress, fetchEmailIndex, senderMatches } from './router.js';
import { referenceIds } from './inbound-email.js';
import {
  buildMail, credentialSecrets, newMessageId, sendViaSmtp, smtpCredential, smtpMode, type SmtpCredential, type SmtpSendError,
} from './smtp.js';
import { ensureSentCopy, rawMessage, SentCopyMailbox, type SentCopy } from './sent-copy.js';
import { checkAmpAttachments, fetchAmpAttachments } from './amp-attachments.js';
import { DAY_MS, sentThrough } from './mail-stats.js';
import { readLedger } from './timers.js';
import type { MailboxConfig, SendAsEntry } from './mail-config.js';

/**
 * An empty sender folder is only removed after it has been quiet for this long. amp-send.sh creates the folder
 * and writes the message a moment later; removing it in between made the send fail with "No such file or directory".
 */
const EMPTY_DIR_GRACE_MS = 60_000;

interface EmailAttachment {
  type: string;
  name: string;
  content: string;
}

interface EmailReplyPayload {
  from: string;
  fromName?: string;
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  body: string;
  html?: string;
  inReplyTo?: string;
  references?: string;
  attachments?: EmailAttachment[];
}

interface MandrillSendResult {
  email: string;
  status: 'sent' | 'queued' | 'rejected' | 'invalid';
  reject_reason?: string;
  _id?: string;
}

/**
 * Send an email via Mandrill transactional API.
 */
async function sendViaMandrill(
  config: GatewayConfig,
  reply: EmailReplyPayload
): Promise<MandrillSendResult[]> {
  const headers: Record<string, string> = {};
  if (reply.inReplyTo) {
    headers['In-Reply-To'] = reply.inReplyTo;
  }

  const message: Record<string, any> = {
    from_email: reply.from,
    from_name: reply.fromName || undefined,
    to: [
      { email: reply.to, type: 'to' as const },
      ...(reply.cc ? reply.cc.split(',').map(e => ({ email: e.trim(), type: 'cc' as const })) : []),
      ...(reply.bcc ? reply.bcc.split(',').map(e => ({ email: e.trim(), type: 'bcc' as const })) : []),
    ],
    subject: reply.subject,
    text: reply.body,
    preserve_recipients: !!(reply.cc || reply.bcc),
    headers: Object.keys(headers).length > 0 ? headers : undefined,
  };

  if (reply.html) {
    message.html = reply.html;
  }

  if (reply.attachments && reply.attachments.length > 0) {
    message.attachments = reply.attachments;
  }

  const payload = {
    key: config.mandrill.apiKey,
    message,
  };

  const response = await fetch('https://mandrillapp.com/api/1.0/messages/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    // Mandrill's error body can echo the message (recipients, subject): its error name only
    const name = ((await response.json().catch(() => null)) as { name?: unknown } | null)?.name;
    throw new Error(`Mandrill API error ${response.status}${typeof name === 'string' && /^[A-Za-z_]{1,40}$/.test(name) ? ` (${name})` : ''}`);
  }

  return response.json() as Promise<MandrillSendResult[]>;
}

/**
 * Send a confirmation message back to the requesting agent via AMP route.
 */
async function sendConfirmation(
  config: GatewayConfig,
  toAddress: string,
  subject: string,
  message: string
): Promise<void> {
  const ampRequest: AMPRouteRequest = {
    to: toAddress,
    subject,
    priority: 'low',
    payload: {
      type: 'notification',
      message,
    },
  };

  try {
    await fetchRoute(`${config.amp.maestroUrl}/api/v1/route`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.amp.apiKey}`,
      },
      body: JSON.stringify(signRoute(ampRequest, config.amp)),
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    console.error('[OUTBOUND] Failed to send confirmation:', (err as Error).message);
  }
}

/**
 * Check if an AMP message is an outbound email request.
 */
function isEmailReplyMessage(msg: AMPMessage): boolean {
  const subject = msg.envelope?.subject || '';
  if (subject.startsWith('[EMAIL-REPLY]')) return true;
  const payloadType = msg.payload?.type;
  if (payloadType === 'emailReply') return true;
  if (msg.payload?.context?.emailReply) return true;
  return false;
}

/**
 * Extract the email reply payload from an AMP message.
 */
function extractReplyPayload(msg: AMPMessage): EmailReplyPayload | null {
  const reply = msg.payload?.context?.emailReply;
  if (!reply) return null;

  if (!reply.from || !reply.to || !reply.subject || !reply.body) {
    // Keys only: never dump bodies, recipients or attachment content into the log.
    console.error(`[OUTBOUND] Incomplete emailReply payload (keys: ${Object.keys(reply).join(',')})`);
    return null;
  }

  return {
    from: reply.from,
    fromName: reply.fromName,
    to: reply.to,
    cc: reply.cc,
    bcc: reply.bcc,
    subject: reply.subject,
    body: reply.body,
    html: reply.html,
    inReplyTo: reply.inReplyTo,
    references: reply.references,
    attachments: reply.attachments,
  };
}

/** Outbound caps (spec 3.9 `limits` defaults). Sizes are counted as sent: attachments at their base64 size. */
// shortcut: the defaults only; `imap.limits` overrides come with the shared config loader (mail-config.ts).
export const OUTBOUND_LIMITS = {
  maxOutboundBytes: 20 * 1024 * 1024,
  maxAttachments: 20,
  maxAttachmentBytes: 20 * 1024 * 1024,
  maxRecipients: 50,
};

/** A transient SMTP failure is retried after these delays, then answered with [EMAIL-FAILED]. */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000];

const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
// Every control character but tab: a CR or LF in a header value starts a new header.
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f]/;

/** An agent's references: far more than the MAX_REFERENCES ids kept */
const MAX_REFERENCES_CHARS = 16 * 1024;

const mb = (bytes: number) => `${bytes / 1024 / 1024} MB`;

/** Why this request must not be sent, or null. Runs before either transport. */
export function checkReply(reply: EmailReplyPayload): string | null {
  const headers: Record<string, unknown> = {
    from: reply.from, fromName: reply.fromName, to: reply.to, cc: reply.cc, bcc: reply.bcc,
    subject: reply.subject, inReplyTo: reply.inReplyTo, references: reply.references,
  };
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') return `${name} is not text`;
    if (CONTROL.test(value)) return `line break or control character in ${name}`;
  }
  if (typeof reply.body !== 'string' || (reply.html != null && typeof reply.html !== 'string')) return 'body is not text';
  if (reply.references != null) {
    if (reply.references.length > MAX_REFERENCES_CHARS) return 'references too long';
    if (referenceIds(reply.references).bad > 0) return 'references must be Message-IDs (<id@domain>) separated by spaces';
  }
  if (!ADDRESS.test(reply.from)) return 'invalid from address';
  if (!ADDRESS.test(reply.to)) return 'invalid to address';
  let recipients = 1;
  for (const name of ['cc', 'bcc'] as const) {
    const list = reply[name];
    if (!list) continue;
    const addresses = list.split(',').map(a => a.trim());
    if (!addresses.every(a => ADDRESS.test(a))) return `invalid ${name} address`;
    recipients += addresses.length;
  }
  if (recipients > OUTBOUND_LIMITS.maxRecipients) return `more than ${OUTBOUND_LIMITS.maxRecipients} recipients`;
  let size = Buffer.byteLength(reply.body) + Buffer.byteLength(reply.html || '');
  if (reply.attachments != null) {
    if (!Array.isArray(reply.attachments)) return 'attachments is not a list';
    if (reply.attachments.length > OUTBOUND_LIMITS.maxAttachments) return `more than ${OUTBOUND_LIMITS.maxAttachments} attachments`;
    for (const a of reply.attachments) {
      if (typeof a?.name !== 'string' || typeof a?.type !== 'string' || typeof a?.content !== 'string') {
        return 'attachment needs name, type and content';
      }
      if (Object.keys(a).some(k => k !== 'name' && k !== 'type' && k !== 'content')) return 'attachment may have only name, type and content';
      if (CONTROL.test(a.name) || CONTROL.test(a.type)) return 'line break or control character in attachment name or type';
      const bytes = Buffer.byteLength(a.content);
      if (bytes > OUTBOUND_LIMITS.maxAttachmentBytes) return `attachment larger than ${mb(OUTBOUND_LIMITS.maxAttachmentBytes)}`;
      size += bytes;
    }
  }
  if (size > OUTBOUND_LIMITS.maxOutboundBytes) return `message larger than ${mb(OUTBOUND_LIMITS.maxOutboundBytes)}`;
  return null;
}

/**
 * The domain of the first To, Cc or Bcc address outside `imap.outbound.allowed_recipients`, or null when all are
 * allowed (or there is no list). Entries are exact addresses or @domain (exactly that domain).
 */
export function recipientOutsideAllowList(config: GatewayConfig, reply: EmailReplyPayload): string | null {
  const allowed = config.routing.allowedRecipients;
  if (!allowed) return null;
  const all = [reply.to, ...[reply.cc, reply.bcc].flatMap(l => (l ? l.split(',') : []))].map(a => a.trim()).filter(Boolean);
  const bad = all.find(a => !allowed.some(p => senderMatches(a, p)));
  return bad ? domainOf(bad) : null;
}

/** Is the AMP sender this agent? Compared as full AMP addresses (spec 3.7), never by name or local part. */
export function isAgent(sender: string, agent: string, tenant: string): boolean {
  return sender.toLowerCase() === buildAddress(agent, tenant).toLowerCase();
}

/**
 * May this agent send as this address through Mandrill? The address must route to the agent, through the same
 * sources as inbound mail (AI Maestro's email index, then routing.yaml routes). The tenant catch-all does not count.
 */
async function ownsAddress(config: GatewayConfig, sender: string, address: string): Promise<boolean> {
  try {
    const entry = (await fetchEmailIndex(config))[address];
    if (entry) {
      return isAgent(sender, entry.agentName, config.amp.tenant)
        || (!!entry.address && sender.toLowerCase() === entry.address.toLowerCase());
    }
  } catch { /* index unavailable: routing.yaml, as inbound routing does */ }
  const route = config.routing.routes[address]; // keys are lower case (mail-config.ts)
  return !!route && isAgent(sender, route.agent, config.amp.tenant);
}

/** Domains of every configured alias: a from there must be a send_as alias (spec 3.7), Mandrill or not. */
function companyDomains(config: GatewayConfig): Set<string> {
  const imap = config.routing.imap;
  const aliases = [
    ...Object.keys(imap?.sendAs || {}), ...Object.keys(imap?.sendAsErrors || {}),
    ...(imap?.mailboxes || []).flatMap(m => m.groups.flatMap(g => g.aliases)),
  ];
  return new Set(aliases.map(domainOf));
}

/** Every address in the text becomes `<address at domain>`. */
export function hideAddresses(text: string): string {
  return text.replace(/[^\s<>"',;:()]+@([A-Za-z0-9.-]+[A-Za-z0-9])/g, '<address at $1>');
}

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase();
}

/**
 * Told about every mail a transport accepted (SMTP, also a partial send; Mandrill sent or queued): the urgent
 * watchdog's acknowledgement (spec 3.6). Never called for a refusal, a failure or shadow mode.
 */
let sentListener: ((agent: string, inReplyTo: string | undefined) => void) | null = null;

export function setSentListener(fn: ((agent: string, inReplyTo: string | undefined) => void) | null): void {
  sentListener = fn;
}

function notifySent(agent: string, inReplyTo: string | undefined): void {
  try {
    sentListener?.(agent, inReplyTo);
  } catch (err) {
    console.error(`[OUTBOUND] sent listener failed: ${errLine(err)}`);
  }
}

/** One line per send, either transport (spec 3.8). No subject, no body, recipient domain only. */
function appendLedger(config: GatewayConfig, entry: {
  alias: string; recipientDomain: string; transport: 'smtp' | 'mandrill'; status: 'sent' | 'partial' | 'failed' | 'shadow'; ampMessageId?: string;
  mailbox?: string; recipients?: number;
}): void {
  try {
    const dir = path.resolve(config.stateDir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dir, 'sent-ledger.jsonl'), JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
  } catch (err) {
    console.error(`[OUTBOUND] Could not write the sent ledger: ${errLine(err)}`);
  }
}

interface Attempt {
  /** 1 for the first send */
  attempt: number;
  /** kept across retries, so a server that already took the mail can drop the copy */
  messageId?: string;
}

/**
 * Handle one emailReply request. Every outcome but a queued retry answers the agent with
 * [EMAIL-SENT] or [EMAIL-FAILED]. Returns the Message-ID to keep when the request must be retried.
 */
async function handleEmailReply(config: GatewayConfig, msg: AMPMessage, attempt: Attempt): Promise<{ retryMessageId?: string }> {
  const sender = typeof msg.envelope?.from === 'string' ? msg.envelope.from : '';
  const reply = extractReplyPayload(msg);
  const subject = failSubject(msg);
  const fail = async (reason: string) => {
    await sendConfirmation(config, sender, `[EMAIL-FAILED] ${subject}`, `Failed to send email\nReason: ${reason}`);
    return {};
  };

  if (!sender) {
    console.error('[OUTBOUND] emailReply without an envelope sender: nobody to answer, dropped');
    return {};
  }
  if (!reply) return fail('incomplete emailReply (from, to, subject and body are required)');

  const problem = checkReply(reply);
  if (problem) {
    console.warn(`[OUTBOUND] Refused request from ${sender}: ${problem}`);
    logEvent('security', `Outbound refused: ${problem}`, { from: sender, error: problem });
    return fail(problem);
  }

  const outside = recipientOutsideAllowList(config, reply);
  if (outside) {
    console.warn(`[OUTBOUND] AUDIT recipient refused: agent ${sender}, a recipient at ${outside} is not on allowed_recipients`);
    logEvent('security', `Outbound refused: recipient at ${outside} not on allowed_recipients`, { from: sender, error: 'recipient not allowed' });
    return fail(`recipient at ${outside} is not on the company's allowed recipient list`);
  }

  const alias = reply.from.toLowerCase();
  const rcpt = domainOf(reply.to);
  // An imap section refused as a whole (imap.error) stops SMTP too (spec 3.9): its send_as is empty then.
  const sendAs = config.routing.imap?.sendAs[alias];
  if (!sendAs && companyDomains(config).has(domainOf(alias))) {
    console.warn(`[OUTBOUND] AUDIT send-as refused: agent ${sender} as a company address not in send_as (${domainOf(alias)})`);
    logEvent('security', `Send-as refused: ${sender}, company address not in send_as`, { error: 'not a send-as alias' });
    return fail(`not a send-as alias: ${alias}`);
  }
  const allowed = sendAs
    ? sendAs.agents.some(a => isAgent(sender, a, config.amp.tenant))
    : await ownsAddress(config, sender, alias);
  if (!allowed) {
    // The requested from may be an outside address: its domain only.
    console.warn(`[OUTBOUND] AUDIT send-as refused: agent ${sender} as an address at ${domainOf(alias)}`);
    logEvent('security', `Send-as refused: ${sender} as an address at ${domainOf(alias)}`, { error: `agent ${sender} not allowed` });
    return fail(`not allowed to send as ${alias}`);
  }

  const mode = smtpMode();
  // A send-as alias is a company mailbox: it goes out by its own SMTP or not at all, never through Mandrill (spec 3.7)
  if (sendAs && mode === 'off') return fail(`SMTP is off on this gateway, so ${alias} cannot send; it is never sent through Mandrill`);
  // G5: the address's own send mode; null keeps the rule from before it (live_aliases decides)
  const addrMode = sendAs?.mode ?? null;
  if (addrMode === 'off') {
    console.warn(`[OUTBOUND] smtp alias=${alias} send mode off: refused`);
    return fail(`sending is off for ${alias} (its send mode is off)`);
  }

  // G10: AMP attachments. Their declared sizes and count are checked with the inline ones now, before any fetch;
  // they are fetched last, once every cheaper check passed (the agent may send as this address)
  const ampList = msg.payload?.attachments;
  const inlineBytes = Buffer.byteLength(reply.body) + Buffer.byteLength(reply.html || '')
    + (reply.attachments ?? []).reduce((n, a) => n + Buffer.byteLength(a.content), 0);
  const ampProblem = checkAmpAttachments(ampList, { count: reply.attachments?.length ?? 0, bytes: inlineBytes },
    { maxCount: OUTBOUND_LIMITS.maxAttachments, maxBase64: OUTBOUND_LIMITS.maxAttachmentBytes, maxTotal: OUTBOUND_LIMITS.maxOutboundBytes });
  if (ampProblem) {
    console.warn(`[OUTBOUND] Refused request from ${sender}: ${ampProblem}`);
    return fail(ampProblem);
  }
  const ampCount = ampList?.length ?? 0;
  /** Fetch the AMP attachments into reply.attachments; the reason when that fails */
  const loadAmp = async (): Promise<string | null> => {
    if (ampCount === 0) return null;
    try {
      reply.attachments = [...(reply.attachments ?? []), ...await fetchAmpAttachments(config, ampList!)];
    } catch (err) {
      console.warn(`[OUTBOUND] AMP attachment refused for ${sender}: ${errLine(err)}`);
      return errLine(err);
    }
    // The caps again over what was really fetched
    return checkReply(reply);
  };

  if (!sendAs) {
    if (!config.mandrill?.apiKey) return fail('Mandrill is not configured on this gateway');
    const ampFailed = await loadAmp();
    if (ampFailed) return fail(ampFailed);
    return sendMandrill(config, msg, reply, sender, alias, rcpt, fail);
  }

  const mailbox = config.routing.imap?.mailboxes.find(m => m.name === sendAs.mailbox);
  if (!mailbox?.smtp) {
    console.error(`[OUTBOUND] smtp alias=${alias} mailbox ${sendAs.mailbox} has no smtp under imap.mailboxes`);
    return fail(`mailbox ${sendAs.mailbox} is not configured for SMTP`);
  }
  const server = mailbox.smtp;
  const messageId = attempt.messageId || newMessageId(alias, msg.envelope?.id);
  const cred = smtpCredential(config.mailboxCredentials, mailbox.credential);

  if (mode === 'shadow' && addrMode === null) {
    appendLedger(config, { alias, recipientDomain: rcpt, transport: 'smtp', status: 'shadow', ampMessageId: msg.envelope?.id, mailbox: mailbox.name });
    console.log(`[OUTBOUND] shadow smtp alias=${alias} mailbox=${sendAs.mailbox} rcpt=${rcpt} attachments=${(reply.attachments?.length ?? 0) + ampCount} credential=${cred ? 'present' : 'missing'} result=not-sent`);
    return fail('gateway in shadow mode');
  }
  if (addrMode === null && !mailbox.liveAliases.some(l => l.alias === alias && l.untilUid === null)) {
    console.warn(`[OUTBOUND] AUDIT smtp alias=${alias} not in live_aliases: refused`);
    return fail('alias not live on the gateway');
  }
  if (!cred) {
    console.error(`[OUTBOUND] smtp alias=${alias} no credential for mailbox ${sendAs.mailbox}`);
    return fail(`no credential for mailbox ${sendAs.mailbox}`);
  }
  const cap = mailbox.limits.maxSendsPerDay;
  if (cap !== null) {
    const sent = sentThrough(config, readLedger(config.stateDir, Date.now() - DAY_MS), mailbox.name).mails;
    if (sent >= cap) {
      console.warn(`[OUTBOUND] smtp alias=${alias} mailbox=${mailbox.name} refused: daily send limit ${cap} reached`);
      logEvent('security', `Send refused: daily send limit of mailbox ${mailbox.name} reached`, { from: alias, error: 'daily send limit' });
      return fail(`daily send limit reached: mailbox ${mailbox.name} sent ${sent} of its ${cap} mails in the last 24 hours (max_sends_per_day). Try again later`);
    }
  }
  const ampFailed = await loadAmp();
  if (ampFailed) return fail(ampFailed);
  const mail = { ...buildMail(withSender(reply, sendAs), messageId), date: new Date() };
  // G5 shadow (the address's, or MAIL_SMTP_MODE=shadow over an address that has a mode): every check above passed
  if (addrMode === 'shadow' || mode === 'shadow') {
    appendLedger(config, { alias, recipientDomain: rcpt, transport: 'smtp', status: 'shadow', ampMessageId: msg.envelope?.id, mailbox: mailbox.name });
    console.log(`[OUTBOUND] shadow smtp alias=${alias} mailbox=${mailbox.name} rcpt=${rcpt} attachments=${mail.attachments.length} result=would-send`);
    logEvent('outbound', `Email not sent, shadow mode: ${alias} -> ${rcpt}`, { from: alias, to: rcpt, ampMessageId: msg.envelope?.id, deliveryStatus: 'shadow' });
    await sendConfirmation(config, sender, `[EMAIL-SHADOW] ${subject}`,
      `Not sent: ${alias} is in trial (shadow) mode, so nothing was delivered to anyone.\n`
      + `Every check passed: with send mode live this mail would go to ${reply.to} through mailbox ${mailbox.name}`
      + ` with ${mail.attachments.length} attachment(s)${ampCount ? ` (${ampCount} fetched by AMP reference)` : ''}.\nSubject: ${subject}`);
    return {};
  }

  let rejected: string[];
  try {
    ({ rejected } = await sendViaSmtp(server, cred, mail));
  } catch (err) {
    const e = err as SmtpSendError;
    // Servers echo refused addresses in their answer: the logs get the text without them, the agent gets it whole.
    const logReason = hideAddresses(e.message);
    if (e.transient && attempt.attempt <= RETRY_DELAYS_MS.length) {
      console.warn(`[OUTBOUND] smtp alias=${alias} rcpt=${rcpt} result=retry attempt=${attempt.attempt} reason=${logReason}`);
      return { retryMessageId: messageId };
    }
    console.error(`[OUTBOUND] smtp alias=${alias} rcpt=${rcpt} result=failed reason=${logReason}`);
    appendLedger(config, { alias, recipientDomain: rcpt, transport: 'smtp', status: 'failed', ampMessageId: msg.envelope?.id });
    logEvent('error', `Email send failed (smtp): ${alias} -> ${rcpt}`, { from: alias, to: rcpt, error: logReason });
    return fail(e.message);
  }
  const status = rejected.length ? 'partial' : 'sent';
  console.log(`[OUTBOUND] smtp alias=${alias} rcpt=${rcpt} result=${status}${rejected.length ? ` refused=${rejected.length}` : ''}`);
  appendLedger(config, { alias, recipientDomain: rcpt, transport: 'smtp', status, ampMessageId: msg.envelope?.id, mailbox: mailbox.name, recipients: recipientCount(reply) });
  // After the ledger, and not awaited: the request finishes now, so a restart during the IMAP step cannot send it again
  queueSentCopy(msg.envelope?.id ?? messageId, () => sentCopier(mailbox, cred, mail, alias), alias);
  notifySent(sender, reply.inReplyTo);
  logEvent('outbound', `Email sent (smtp): ${alias} -> ${rcpt}`, { from: alias, to: rcpt, ampMessageId: msg.envelope?.id, deliveryStatus: status });
  // Not retried: the accepted recipients already have it.
  await sendConfirmation(config, sender, `[EMAIL-SENT] ${subject}`,
    `Email sent to ${reply.to}\nSubject: ${subject}\nStatus: ${status}\nTransport: smtp\nMessage-ID: ${messageId}`
    + (mail.attachments.length ? `\nAttachments: ${mail.attachments.length}${ampCount ? ` (${ampCount} fetched by AMP reference)` : ''}` : '')
    + (rejected.length ? `\nNot delivered to (refused by the server): ${rejected.join(', ')}` : ''));
  return {};
}

/** One Sent copy at a time (one extra IMAP connection at most), each bounded */
const SENT_COPY_TIMEOUT_MS = 120_000;
const SENT_COPIES_KEPT = 500;
// shortcut: results are kept in memory for /api/stats, so a restart forgets them (shown as null); a file if the page needs them across restarts
const sentCopyResults = new Map<string, SentCopy>();
let sentCopyQueue: Promise<void> = Promise.resolve();

function queueSentCopy(key: string, run: () => Promise<SentCopy>, alias: string): void {
  sentCopyQueue = sentCopyQueue.then(async () => {
    let timer: NodeJS.Timeout | undefined;
    const r = await Promise.race([run(), new Promise<SentCopy>((res) => { timer = setTimeout(() => res('failed'), SENT_COPY_TIMEOUT_MS); })])
      .catch((): SentCopy => 'failed').finally(() => clearTimeout(timer));
    console.log(`[OUTBOUND] smtp alias=${alias} sent-copy=${r}`);
    sentCopyResults.set(key, r);
    if (sentCopyResults.size > SENT_COPIES_KEPT) sentCopyResults.delete(sentCopyResults.keys().next().value!);
  });
}

/** The Sent copy of a send, by its AMP message id (G12); undefined while pending or forgotten */
export function sentCopyOf(ampMessageId: string | undefined): SentCopy | undefined {
  return ampMessageId ? sentCopyResults.get(ampMessageId) : undefined;
}

/** Tests: resolves when every queued Sent copy is done */
export function sentCopiesIdle(): Promise<void> {
  return sentCopyQueue;
}

/** To + Cc + Bcc (checkReply already refused anything that is not a plain address list) */
function recipientCount(reply: EmailReplyPayload): number {
  return 1 + [reply.cc, reply.bcc].reduce((n, l) => n + (l ? l.split(',').length : 0), 0);
}

/**
 * The alias's sender name and signature (G13), set by the operator in send_as: the agent's fromName counts only
 * when the alias has no from_name, and the signature is always added.
 */
export function withSender(reply: EmailReplyPayload, sendAs: Pick<SendAsEntry, 'fromName' | 'signature'>) {
  const sig = sendAs.signature;
  return {
    ...reply,
    alias: reply.from,
    fromName: sendAs.fromName ?? reply.fromName,
    body: sig ? `${reply.body.trimEnd()}\n\n-- \n${sig}\n` : reply.body,
    html: sig && reply.html ? addHtmlSignature(reply.html, sig) : reply.html,
  };
}

function addHtmlSignature(html: string, sig: string): string {
  const esc = sig.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`).replace(/\n/g, '<br>');
  const block = `<p>-- <br>${esc}</p>`;
  const i = html.toLowerCase().lastIndexOf('</body>');
  return i < 0 ? html + block : html.slice(0, i) + block + html.slice(i);
}

type SentCopier = (mailbox: MailboxConfig, cred: SmtpCredential, mail: ReturnType<typeof buildMail>, alias: string) => Promise<SentCopy>;

/** G12: one IMAP connection after the send; a failure is logged and reported, never fails the send */
const realSentCopier: SentCopier = async (mailbox, cred, mail, alias) => {
  const client = new SentCopyMailbox({ host: mailbox.host, port: mailbox.port, username: cred.user, password: cred.pass, token: cred.token });
  try {
    await client.connect();
    return await ensureSentCopy(client, () => rawMessage(mail), mail.messageId);
  } catch (err) {
    console.error(`[OUTBOUND] smtp alias=${alias} mailbox=${mailbox.name} copy in Sent failed: ${hideAddresses(errLineWithout(err, credentialSecrets(cred)))}`);
    return 'failed';
  } finally {
    await client.close();
  }
};
let sentCopier: SentCopier = realSentCopier;

/** Tests only: the Sent copy without a real IMAP server */
export function setSentCopierForTests(f: SentCopier | null): void {
  sentCopier = f ?? realSentCopier;
}

async function sendMandrill(
  config: GatewayConfig,
  msg: AMPMessage,
  reply: EmailReplyPayload,
  sender: string,
  alias: string,
  rcpt: string,
  fail: (reason: string) => Promise<object>,
): Promise<object> {
  let result: MandrillSendResult | undefined;
  try {
    result = (await sendViaMandrill(config, reply))?.[0];
    if (!result) throw new Error('Mandrill returned no result');
  } catch (err) {
    console.error(`[OUTBOUND] mandrill alias=${alias} rcpt=${rcpt} result=error reason=${errLine(err)}`);
    appendLedger(config, { alias, recipientDomain: rcpt, transport: 'mandrill', status: 'failed', ampMessageId: msg.envelope?.id });
    logEvent('error', `Email send error (mandrill): ${alias} -> ${rcpt}`, { from: alias, to: rcpt, error: errLine(err) });
    return fail(`send error: ${errLine(err)}`);
  }

  if (result.status === 'sent' || result.status === 'queued') {
    console.log(`[OUTBOUND] mandrill alias=${alias} rcpt=${rcpt} result=${result.status} id=${result._id || 'no-id'}`);
    appendLedger(config, { alias, recipientDomain: rcpt, transport: 'mandrill', status: 'sent', ampMessageId: msg.envelope?.id });
    notifySent(sender, reply.inReplyTo);
    logEvent('outbound', `Email sent (mandrill): ${alias} -> ${rcpt}`, { from: alias, to: rcpt, ampMessageId: msg.envelope?.id, deliveryStatus: result.status });
    await sendConfirmation(config, sender, `[EMAIL-SENT] ${reply.subject}`,
      `Email sent to ${reply.to}\nSubject: ${reply.subject}\nStatus: ${result.status}\nMandrill ID: ${result._id || 'n/a'}`);
    return {};
  }

  console.error(`[OUTBOUND] mandrill alias=${alias} rcpt=${rcpt} result=${result.status} reason=${result.reject_reason || 'unknown'}`);
  appendLedger(config, { alias, recipientDomain: rcpt, transport: 'mandrill', status: 'failed', ampMessageId: msg.envelope?.id });
  logEvent('error', `Email rejected by Mandrill: ${alias} -> ${rcpt}`, { from: alias, to: rcpt, error: `${result.status}: ${result.reject_reason}` });
  return fail(`${result.status}: ${result.reject_reason || 'unknown'}`);
}

/**
 * Move an unprocessable message out of the inbox. Parking rather than
 * deleting keeps the payload available for debugging.
 */
function parkFile(undeliverableDir: string, filePath: string, reason: string): void {
  try {
    fs.mkdirSync(undeliverableDir, { recursive: true });
    const target = path.join(undeliverableDir, path.basename(filePath));
    fs.renameSync(filePath, target);
    console.warn(`[OUTBOUND] Undeliverable (${reason}), parked at ${target}`);
  } catch (err) {
    console.error(`[OUTBOUND] Failed to park ${filePath}: ${errLine(err)}`);
  }
}

/**
 * Remove a handled request. If it cannot be deleted it is renamed away (`.done`, which no scan reads), so it is never
 * handled, and sent, again.
 */
const unremovable = new Set<string>();

function removeFinished(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return;
    try {
      fs.renameSync(filePath, `${filePath}.done`);
    } catch (err2) {
      // Last resort for this process's life: the scan skips it.
      unremovable.add(filePath);
      console.error(`[OUTBOUND] Could not remove handled request ${path.basename(filePath)}: ${errLine(err2)}`);
    }
  }
}

interface RetryRecord {
  attempt: number;
  nextAt: number;
  /** When the first attempt was queued (monitoring: no retry may be older than 30 minutes, spec 3.13) */
  firstAt?: number;
  messageId: string;
  msg: AMPMessage;
}

function retryDir(config: GatewayConfig): string {
  return path.join(path.resolve(config.stateDir), 'outbound-retry');
}

/** Queue the next attempt. Written to a temp file, then renamed, mode 0600: it holds the request body. */
function writeRetry(config: GatewayConfig, name: string, record: RetryRecord): void {
  const dir = retryDir(config);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, name);
  fs.writeFileSync(`${target}.tmp`, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(`${target}.tmp`, target);
}

function failSubject(msg: AMPMessage): string {
  const s = msg?.payload?.context?.emailReply?.subject;
  return typeof s === 'string' ? s : (msg?.envelope?.subject || '(no subject)');
}

/**
 * Handle a request and queue it for a retry if it asks for one. Returns true when a retry was queued under `name`.
 * Anything that throws, or a retry that cannot be queued, ends in [EMAIL-FAILED]: never a silent drop.
 */
async function handleAndQueue(config: GatewayConfig, msg: AMPMessage, name: string, attempt: number, messageId: string | undefined, now: number, firstAt = now): Promise<boolean> {
  let reason: string;
  try {
    const out = await handleEmailReply(config, msg, { attempt, messageId });
    if (!out.retryMessageId) return false;
    reason = 'temporary error and the retry could not be queued';
    writeRetry(config, name, { attempt: attempt + 1, nextAt: now + RETRY_DELAYS_MS[attempt - 1], firstAt, messageId: out.retryMessageId, msg });
    return true;
  } catch (err) {
    console.error(`[OUTBOUND] Error handling ${name}: ${errLine(err)}`);
    reason ??= `gateway error: ${errLine(err)}`;
  }
  if (msg?.envelope?.from) {
    await sendConfirmation(config, msg.envelope.from, `[EMAIL-FAILED] ${failSubject(msg)}`, `Failed to send email\nReason: ${reason}`);
  }
  return false;
}

/**
 * What monitoring reads (spec 3.13): when the inbox or pending queue was last read, and the queued retries (file name
 * -> when its first attempt was queued) as the last retry scan found them.
 */
const outboundSeen = { lastReadOkAt: null as number | null, retries: new Map<string, number>() };

export interface OutboundStatus { lastReadOkAt: number | null; retryBacklog: number; oldestRetryAt: number | null }

export function outboundStatus(): OutboundStatus {
  const firsts = [...outboundSeen.retries.values()];
  return { lastReadOkAt: outboundSeen.lastReadOkAt, retryBacklog: firsts.length, oldestRetryAt: firsts.length ? Math.min(...firsts) : null };
}

async function processRetries(config: GatewayConfig, now: number): Promise<void> {
  let files: string[];
  try {
    files = fs.readdirSync(retryDir(config)).filter(f => f.endsWith('.json'));
  } catch {
    outboundSeen.retries.clear();
    return;
  }
  const seen = new Map<string, number>();
  for (const file of files) {
    const filePath = path.join(retryDir(config), file);
    let record: RetryRecord;
    try {
      record = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch (err) {
      console.error(`[OUTBOUND] Unreadable retry ${file}, set aside: ${errLine(err)}`);
      try { fs.renameSync(filePath, `${filePath}.corrupt`); } catch { /* next poll tries again */ }
      continue;
    }
    // A record from before firstAt was kept: its file time is the best bound there is
    const firstAt = record.firstAt ?? fs.statSync(filePath, { throwIfNoEntry: false })?.mtimeMs ?? now;
    if (record.nextAt > now) { seen.set(file, firstAt); continue; }
    // A queued next attempt replaces this file by rename; otherwise the request is finished.
    if (await handleAndQueue(config, record.msg, file, record.attempt, record.messageId, now, firstAt)) {
      seen.set(file, firstAt);
    } else {
      removeFinished(filePath);
    }
  }
  outboundSeen.retries = seen;
}

/**
 * Scan the AMP filesystem inbox for outbound email requests, after the queued SMTP retries that are due.
 */
export async function scanInbox(config: GatewayConfig, now = Date.now()): Promise<void> {
  await processRetries(config, now);

  const inboxDir = config.amp.inboxDir;
  if (!inboxDir) return;
  // No inbox folder yet (nothing ever arrived): a good read of nothing
  if (!fs.existsSync(inboxDir)) { outboundSeen.lastReadOkAt = now; return; }

  // Same convention as the Slack gateway: files we can't process are parked
  // next to the inbox instead of being re-read and re-logged forever.
  const undeliverableDir = path.join(path.dirname(inboxDir), 'undeliverable');

  let senderDirs: string[];
  try {
    senderDirs = fs.readdirSync(inboxDir).filter(d => {
      const full = path.join(inboxDir, d);
      return fs.statSync(full).isDirectory();
    });
  } catch {
    return;
  }
  outboundSeen.lastReadOkAt = now;

  for (const senderDir of senderDirs) {
    const senderPath = path.join(inboxDir, senderDir);
    let files: string[];
    try {
      files = fs.readdirSync(senderPath).filter(f => f.endsWith('.json'));
    } catch {
      continue;
    }

    for (const file of files) {
      const filePath = path.join(senderPath, file);
      if (unremovable.has(filePath)) continue;
      let msg: AMPMessage;
      try {
        msg = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      } catch (err) {
        parkFile(undeliverableDir, filePath, `unparseable JSON: ${errLine(err)}`);
        continue;
      }

      if (isEmailReplyMessage(msg) && msg.local?.verification?.state !== 'verified') {
        // As on the pending intake: envelope.from is a claim until AI Maestro checked the signature; never sent, never answered
        console.warn(`[OUTBOUND] AUDIT request ${senderDir}/${file} refused: AI Maestro did not verify its sender's signature`);
        logEvent('security', 'Outbound refused: sender not verified by AI Maestro', { error: 'sender not verified' });
      } else if (isEmailReplyMessage(msg)) {
        await handleAndQueue(config, msg, `${senderDir}-${file}`, 1, undefined, now);
      }

      // A queued retry has its own copy; this one is finished either way.
      removeFinished(filePath);
    }

    // Clean up empty sender directories
    try {
      const remaining = fs.readdirSync(senderPath);
      if (remaining.length === 0 && Date.now() - fs.statSync(senderPath).mtimeMs > EMPTY_DIR_GRACE_MS) {
        fs.rmdirSync(senderPath);
      }
    } catch {}
  }
}

export type OutboundSource = 'files' | 'amp-pending';

/** OUTBOUND_SOURCE (spec 3.9): `files` (default, the local AMP inbox) or `amp-pending`; anything else is null. */
export function outboundSource(value = process.env.OUTBOUND_SOURCE): OutboundSource | null {
  const v = (value || 'files').trim().toLowerCase();
  return v === 'files' || v === 'amp-pending' ? v : null;
}

/**
 * The ids of pending-queue requests this gateway has taken (spec 3.7, front desk). `started` is written before the
 * send and `done` after it was answered, both before the id is acknowledged. So a request the queue hands out again
 * (the gateway crashed before the ack, or the ack failed) is acknowledged without a second send, and one that was
 * cut off mid-send is answered with [EMAIL-FAILED] instead of being sent again blind.
 */
type Processed = Record<string, { state: 'started' | 'done'; at: number }>;

// AI Maestro drops a queued message after AMP_RELAY_TTL_DAYS (7 by default); an id still queued is re-stamped on every
// poll, so pruning after 7 quiet days cannot forget an id the queue can still hand out.
const PROCESSED_KEEP_MS = 7 * 24 * 60 * 60_000;
const PROCESSED_MAX = 5000;

function processedFile(config: GatewayConfig): string {
  return path.join(path.resolve(config.stateDir), 'outbound-processed.json');
}

/** Unreadable is not "empty": an empty ledger would send every request still in the queue again. */
export function loadProcessed(config: GatewayConfig): Processed {
  const file = processedFile(config);
  for (const candidate of [file, `${file}.bak`]) {
    try {
      const data = JSON.parse(fs.readFileSync(candidate, 'utf-8'));
      if (data && typeof data === 'object' && !Array.isArray(data)) return data as Processed;
    } catch (err: any) {
      if (err?.code === 'ENOENT' && candidate === file && !fs.existsSync(`${file}.bak`)) return {};
    }
  }
  throw new Error(`${path.basename(file)} and its .bak are unreadable; delete both to accept that queued requests may be sent again`);
}

function saveProcessed(config: GatewayConfig, processed: Processed, now: number): void {
  const entries = Object.entries(processed)
    .filter(([, v]) => now - v.at < PROCESSED_KEEP_MS)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, PROCESSED_MAX);
  const file = processedFile(config);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
  fs.renameSync(`${file}.tmp`, file);
}

// Few per page: one request may be ~20 MB and the front desk VM is small (spec 3.14).
const PENDING_LIMIT = 3;
const PENDING_ROUNDS = 20;
/** One page is never read past this many bytes. */
const PENDING_MAX_BYTES = 64 * 1024 * 1024;

/** The body as text, never more than maxBytes read (as AI Maestro's own client, lib/amp-pending-pull.mjs). */
async function readBounded(res: Response, maxBytes: number): Promise<string> {
  if (Number(res.headers.get('content-length')) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error('answer too large');
  }
  if (!res.body) return res.text();
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
    n += c.length;
    if (n > maxBytes) throw new Error('answer too large');
    chunks.push(Buffer.from(c));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Read outbound requests from AI Maestro's pending queue for the gateway's own AMP identity (standard AMP pickup:
 * GET /api/v1/messages/pending, POST /api/v1/messages/pending/ack). Each id is acknowledged only after its request
 * was sent, queued for a retry, or answered with [EMAIL-FAILED].
 */
/** A request older than this is not sent: the agent asked for it a day ago and may have moved on */
const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** How long the request waited: AI Maestro's queued_at, else the envelope's timestamp; 0 when neither is a date */
function pendingAgeMs(m: { queued_at?: unknown; envelope?: { timestamp?: unknown } }, now: number): number {
  const at = Date.parse(String(typeof m.queued_at === 'string' ? m.queued_at : m.envelope?.timestamp ?? ''));
  return Number.isFinite(at) ? now - at : 0;
}

export async function scanPending(config: GatewayConfig, now = Date.now()): Promise<void> {
  await processRetries(config, now);

  let processed: Processed;
  try {
    processed = loadProcessed(config);
  } catch (err) {
    console.error(`[OUTBOUND] Pending queue not read: ${errLine(err)}`);
    return;
  }
  const base = `${config.amp.maestroUrl.replace(/\/+$/, '')}/api/v1/messages/pending`;
  const headers = { Authorization: `Bearer ${config.amp.apiKey}`, Accept: 'application/json' };

  for (let round = 0; round < PENDING_ROUNDS; round++) {
    let res: Response;
    try {
      res = await fetch(`${base}?limit=${PENDING_LIMIT}`, { headers, redirect: 'error', signal: AbortSignal.timeout(60_000) });
    } catch (err) {
      logOnce('pending-net', `[OUTBOUND] Pending queue unreachable: ${(err as Error)?.name === 'TimeoutError' ? 'timed out' : 'network error'}`);
      return;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      // The status only: never the URL's query or a header.
      logOnce(`pending-${res.status}`, `[OUTBOUND] Pending queue: HTTP ${res.status}`);
      return;
    }
    let data: { messages?: unknown[]; remaining?: number } | null;
    try {
      data = JSON.parse(await readBounded(res, PENDING_MAX_BYTES));
    } catch (err) {
      logOnce('pending-answer-read', `[OUTBOUND] Pending queue: unreadable answer (${errLine(err)})`);
      return;
    }
    if (!data || typeof data !== 'object') {
      logOnce('pending-answer-shape', '[OUTBOUND] Pending queue: unexpected answer');
      return;
    }
    outboundSeen.lastReadOkAt = now;
    const messages = Array.isArray(data?.messages) ? data.messages : [];
    const ids: string[] = [];
    for (const raw of messages) {
      const m = raw as { id?: unknown; envelope?: AMPMessage['envelope']; payload?: AMPMessage['payload']; verification?: { state?: unknown }; queued_at?: unknown };
      const id = typeof m?.id === 'string' && m.id ? m.id : m?.envelope?.id;
      if (typeof id !== 'string' || !id || id.length > 256) {
        logOnce('pending-noid', '[OUTBOUND] Pending queue: a message without a usable id was skipped (it cannot be acknowledged)');
        continue;
      }
      const msg = { envelope: m.envelope, payload: m.payload } as AMPMessage;
      const seen = processed[id];
      const name = `pending-${createHash('sha256').update(id).digest('hex').slice(0, 32)}.json`;
      if (seen?.state === 'started' && fs.existsSync(path.join(retryDir(config), name))) {
        // It was queued for an SMTP retry before the crash: the retry answers it.
      } else if (seen?.state === 'started') {
        console.error(`[OUTBOUND] Request ${id} was cut off mid-send by a restart: answered, not sent again`);
        if (msg.envelope?.from) {
          await sendConfirmation(config, msg.envelope.from, `[EMAIL-FAILED] ${failSubject(msg)}`,
            'Failed to send email\nReason: the gateway restarted while sending it, so it may or may not have gone out. Check the Sent folder before sending it again');
        }
      } else if (!seen && isEmailReplyMessage(msg) && m.verification?.state !== 'verified') {
        // envelope.from is only a claim until AI Maestro checked the sender's signature: an unproven request is never
        // sent, and not answered either (the answer would go to whoever the claim names)
        console.warn(`[OUTBOUND] AUDIT request ${id} refused: AI Maestro did not verify its sender's signature`);
        logEvent('security', 'Outbound refused: sender not verified by AI Maestro', { error: 'sender not verified' });
      } else if (!seen && isEmailReplyMessage(msg) && pendingAgeMs(m, now) > PENDING_MAX_AGE_MS) {
        await sendConfirmation(config, msg.envelope.from, `[EMAIL-FAILED] ${failSubject(msg)}`,
          'Failed to send email\nReason: the request waited more than 24 hours in the queue, so it was not sent. Send it again if it is still wanted');
      } else if (!seen && isEmailReplyMessage(msg)) {
        processed[id] = { state: 'started', at: now };
        saveProcessed(config, processed, now);
        await handleAndQueue(config, msg, name, 1, undefined, now);
      }
      processed[id] = { state: 'done', at: now };
      saveProcessed(config, processed, now);
      ids.push(id);
    }
    if (ids.length) {
      try {
        const res = await fetch(`${base}/ack`, {
          method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids }), redirect: 'error', signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const acked = Number(((await res.json().catch(() => null)) as { acknowledged?: unknown } | null)?.acknowledged);
        if (Number.isFinite(acked) && acked < ids.length) {
          logOnce('pending-ack-short', `[OUTBOUND] Pending ack: AI Maestro acknowledged ${acked} of ${ids.length}; the rest come back and are acknowledged again`);
        }
      } catch (err) {
        // The ledger says done: the next poll acknowledges them without sending again.
        console.error(`[OUTBOUND] Pending ack failed: ${errLine(err)}`);
        return;
      }
    }
    if (!data.remaining || ids.length === 0) break;
  }
}

/**
 * Start the outbound polling loop: the AMP filesystem inbox, or AI Maestro's pending queue (OUTBOUND_SOURCE).
 */
export function startOutboundPoller(config: GatewayConfig): () => void {
  let pollTimeoutId: NodeJS.Timeout | null = null;
  const source = outboundSource();
  if (!source) {
    console.error(`[OUTBOUND] OUTBOUND_SOURCE="${process.env.OUTBOUND_SOURCE}" is not files or amp-pending: outbound is off`);
    return () => {};
  }
  const scan = source === 'amp-pending' ? scanPending : scanInbox;

  const poll = async () => {
    try {
      await scan(config);
    } catch (err) {
      console.error('[OUTBOUND] Poll error:', (err as Error).message);
    }
    pollTimeoutId = setTimeout(poll, config.outbound.pollIntervalMs);
  };

  // Initial poll after short delay
  pollTimeoutId = setTimeout(poll, 5000);
  console.log(`[OUTBOUND] Starting ${source === 'amp-pending' ? 'AMP pending-queue' : 'filesystem'} poller (interval: ${config.outbound.pollIntervalMs}ms)`);

  return () => {
    if (pollTimeoutId) {
      clearTimeout(pollTimeoutId);
      pollTimeoutId = null;
    }
    console.log('[OUTBOUND] Poller stopped');
  };
}
