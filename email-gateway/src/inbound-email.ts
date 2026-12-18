/**
 * One inbound mail, whichever transport brought it (Mandrill webhook or IMAP poll).
 * Everything after this record is shared: content security, attachment storage and the AMP payload.
 */

import { resolveTrust, type EmailAuthResult, type SecurityConfig } from './content-security.js';

export interface InboundAttachment {
  name: string;
  type: string;
  size: number;
  /** In memory (Mandrill: it arrived inside the webhook body) */
  content?: Buffer;
  /** Already on disk (IMAP: streamed there while the message was parsed) */
  stagedPath?: string;
  /** Not saved: over the size cap, or past the count cap */
  dropped?: 'too-large' | 'too-many';
}

export type InboundTrust = 'operator' | 'external' | 'spoofed';

export interface InboundEmail {
  transport: 'mandrill' | 'imap';
  tenant: string;
  /** IMAP only */
  mailbox?: string;
  folder?: string;
  uid?: number;
  /** The address it was routed by */
  alias: string;
  from: string;
  fromName: string | null;
  to: string[];
  cc: string[];
  subject: string;
  messageId: string | null;
  inReplyTo: string | null;
  references: string | null;
  textBody: string | null;
  htmlBody: string | null;
  attachments: InboundAttachment[];
  auth: {
    spf: string;
    /** true: a DKIM signature passed; null: no DKIM result */
    dkim: boolean | null;
    dmarc: string;
    /** IMAP: how the receiving server vouched for the From domain */
    via?: 'dmarc' | 'dkim' | 'spf';
    /** IMAP: the authserv-id whose Authentication-Results was read */
    authservId?: string;
  };
  trust: InboundTrust;
  trustReason: string;
  /** Mandrill only */
  spamScore: number | null;
  /** IMAP: the mail came from the spam folder (spam.mode: deliver) */
  spamFolder?: boolean;
  /** IMAP: the message was over max_fetch_bytes; only its headers were read */
  headersOnly?: boolean;
  /** IMAP: the body stalled the connection on max_body_timeouts polls; only its headers were read */
  bodyTimedOut?: boolean;
  /** A body or the message was cut by a cap (context.email.truncated) */
  truncated?: boolean;
  /** The agent gets this mail as a copy (context.email.copy) */
  copy?: boolean;
}

/** A plain address: no quotes, angle brackets or spaces (a quoted local part can carry any text) */
const MAIL_ADDRESS = /^[\x21-\x7e]+$/;
const MAIL_ADDRESS_SHAPE = /^[^@\s<>"]+@[^@\s<>"]+$/;

/** The sender's address when it is a plain one, else "" (never sender text in a message or a log) */
export function plainAddress(raw: unknown): string {
  const a = String(raw ?? '').trim().toLowerCase();
  // Printable ASCII only: a fullwidth '<' or a zero-width space is text a model reads (SMTPUTF8 local parts are lost)
  return MAIL_ADDRESS.test(a) && MAIL_ADDRESS_SHAPE.test(a) ? a : '';
}

/** A Message-ID style value ("<left@right>") kept only in that strict form, else null */
export function plainMessageId(raw: string | null | undefined): string | null {
  return raw && /^<[\x21-\x3b\x3d\x3f-\x7e]{1,250}@[\x21-\x3b\x3d\x3f-\x7e]{1,250}>$/.test(raw.trim()) ? raw.trim() : null;
}

/** At most this many ids in References: the first (the thread's root) and the newest (RFC 5322 3.6.4 trimming) */
export const MAX_REFERENCES = 20;

/** The ids of a References value, in order; `bad` counts tokens that are not one plain Message-ID */
export function referenceIds(raw: string | null | undefined): { ids: string[]; bad: number } {
  const tokens = String(raw ?? '').replace(/></g, '> <').trim().split(/\s+/).filter(Boolean);
  const ids = tokens.map(plainMessageId).filter((t): t is string => t !== null);
  return { ids, bad: tokens.length - ids.length };
}

/** Keep the root and the newest ids, at most MAX_REFERENCES */
export function trimReferences(ids: string[]): string[] {
  return ids.length <= MAX_REFERENCES ? ids : [ids[0], ...ids.slice(ids.length - MAX_REFERENCES + 1)];
}

/** The address Mandrill received the mail at (ours), not the first To the sender wrote (it can be anyone's) */
export function mandrillRecipient(msg: any): string {
  return String((typeof msg?.email === 'string' && msg.email) || msg?.to?.[0]?.[0] || '');
}

/** Mandrill's SPF and DKIM pass for whatever domain sent; only DMARC ties them to the From address */
export function mandrillSenderAuthenticated(a: EmailAuthResult): boolean {
  return a.spf === 'pass' && a.dkim?.valid === true && a.dmarc === 'pass';
}

/** The Mandrill webhook's `msg` as an InboundEmail. Operator trust needs SPF, DKIM and DMARC pass (resolveTrust). */
export function fromMandrill(msg: any, tenant: string, alias: string, authResult: EmailAuthResult, security: SecurityConfig): InboundEmail {
  const from = plainAddress(msg.from_email);
  const trust = resolveTrust(from, security, authResult);
  const score = msg?.spam_report?.score;
  const attachments: InboundAttachment[] = Object.entries<any>(msg.attachments || {}).map(([key, att]) => {
    const content = att.base64 ? Buffer.from(att.content, 'base64') : Buffer.from(att.content ?? '');
    return { name: att.name || key, type: att.type || 'application/octet-stream', size: content.length, content };
  });
  const addrs = (list: unknown): string[] => (Array.isArray(list) ? list.map((x) => String(Array.isArray(x) ? x[0] : x)) : []);
  return {
    transport: 'mandrill',
    tenant,
    alias,
    from,
    fromName: msg.from_name || null,
    to: addrs(msg.to),
    cc: addrs(msg.cc),
    subject: msg.subject,
    messageId: msg.headers?.['Message-Id'] || null,
    inReplyTo: msg.headers?.['In-Reply-To'] || null,
    references: msg.headers?.['References'] || null,
    textBody: msg.text || null,
    htmlBody: msg.html || null,
    attachments,
    auth: {
      spf: authResult.spf ?? 'none',
      dkim: authResult.dkim ? authResult.dkim.valid : null,
      dmarc: authResult.dmarc ?? 'none',
    },
    trust: trust.level === 'operator' ? 'operator' : 'external',
    trustReason: trust.reason,
    spamScore: typeof score === 'number' && Number.isFinite(score) ? score : null,
  };
}

/** The domain of an address, for logs that must not carry the address itself. */
export function domainOf(address: string): string {
  const a = String(address ?? '');
  return a.includes('@') ? a.slice(a.lastIndexOf('@') + 1).toLowerCase() : '?';
}
