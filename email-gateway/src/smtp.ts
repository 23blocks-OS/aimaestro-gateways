/**
 * SMTP send-as transport (spec IMAP-SMTP-TIMERS-SPEC.md, 3.7).
 *
 * The gateway logs in to the company mailbox and sends with `From:` set to one of its aliases. Which aliases exist,
 * and which agents may use each, is `imap.outbound.send_as` in routing.yaml, validated by mail-config.ts.
 */

import { createHash, randomUUID } from 'crypto';
import nodemailer from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js';
import type { MailboxCredential } from './mail-config.js';
import { errLineWithout } from './log-hygiene.js';
import { referenceIds, trimReferences } from './inbound-email.js';

export type SmtpMode = 'off' | 'shadow' | 'live';

export function smtpMode(value = process.env.MAIL_SMTP_MODE): SmtpMode {
  const v = (value || 'off').trim().toLowerCase();
  if (v === 'shadow' || v === 'live' || v === 'off') return v;
  console.warn(`[SMTP] MAIL_SMTP_MODE="${value}" is not off, shadow or live - SMTP is off`);
  return 'off';
}

export interface SmtpServer {
  host: string;
  port: number;
}

export interface SmtpCredential {
  user: string;
  pass: string;
}

/**
 * The one place the transport gets its login: the mailbox's credential, read from the credentials file at start
 * (config.ts). App password today; XOAUTH2 (F001) replaces only this function.
 */
export function smtpCredential(credentials: Record<string, MailboxCredential>, credential: string): SmtpCredential | null {
  const c = credentials[credential];
  return c ? { user: c.username, pass: c.password } : null;
}

/** Implicit TLS on 465 with the certificate checked. Never log the result: it holds the password. */
export function transportOptions(server: SmtpServer, cred: SmtpCredential): SMTPTransport.Options {
  return {
    host: server.host,
    port: server.port,
    secure: true,
    auth: { user: cred.user, pass: cred.pass },
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    logger: false,
    debug: false,
  };
}

type TransportFactory = (options: SMTPTransport.Options) => { sendMail(mail: object): Promise<SMTPTransport.SentMessageInfo>; close(): void };
let transportFactory: TransportFactory = (o) => nodemailer.createTransport(o);

/** Tests only: the fake SMTP server's certificate is self-signed, so tests add it as a trusted CA here. */
export function setTransportFactoryForTests(f: TransportFactory | null): void {
  transportFactory = f ?? ((o) => nodemailer.createTransport(o));
}

export interface OutboundMail {
  alias: string;
  fromName?: string;
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  body: string;
  html?: string;
  inReplyTo?: string;
  /** The parent mail's References, as the agent got it (G11); the parent's id is added here, not by the agent */
  references?: string;
  attachments?: { type: string; name: string; content: string }[];
}

/** A reply's References (G11): the parent's References plus the parent's Message-ID, each id once */
export function replyReferences(parentReferences: string | undefined, inReplyTo: string | undefined): string[] | undefined {
  const ids = [...new Set([...referenceIds(parentReferences).ids, ...(inReplyTo ? [inReplyTo] : [])])];
  return ids.length ? trimReferences(ids) : undefined;
}

/** Made from the AMP message id when there is one, so a resend after a crash carries the same Message-ID. */
export function newMessageId(alias: string, ampId?: string): string {
  const local = ampId ? createHash('sha256').update(ampId).digest('hex').slice(0, 32) : randomUUID();
  return `<${local}@${alias.split('@')[1]}>`;
}

/** Fields are mapped one by one: nothing an agent sends can become a nodemailer `path` or `href`. */
export function buildMail(mail: OutboundMail, messageId: string) {
  return {
    from: mail.fromName ? { name: mail.fromName, address: mail.alias } : mail.alias,
    to: mail.to,
    cc: mail.cc || undefined,
    bcc: mail.bcc || undefined,
    subject: mail.subject,
    text: mail.body,
    html: mail.html || undefined,
    messageId,
    inReplyTo: mail.inReplyTo || undefined,
    references: replyReferences(mail.references, mail.inReplyTo),
    attachments: (mail.attachments || []).map(a => ({
      filename: a.name,
      contentType: a.type,
      content: a.content,
      encoding: 'base64',
    })),
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}

export class SmtpSendError extends Error {
  constructor(message: string, readonly transient: boolean) {
    super(message);
  }
}

/** 4xx, timeouts and lost connections are worth a retry; 5xx, a refused login and a TLS or certificate error are not. */
export function isTransient(err: any): boolean {
  const code = Number(err?.responseCode);
  if (code >= 500) return false;
  if (code >= 400) return true;
  if (err?.code === 'EAUTH' || err?.code === 'EENVELOPE' || err?.code === 'EMESSAGE' || err?.code === 'ETLS') return false;
  if (/certificate|self[- ]signed|wrong version number|handshake/i.test(String(err?.message))) return false;
  return true;
}

/**
 * Send one mail. Resolves the recipients the server refused while it took the mail for the others (nodemailer
 * resolves when at least one is accepted). Throws SmtpSendError with a one-line reason that never holds the password.
 */
export async function sendViaSmtp(server: SmtpServer, cred: SmtpCredential, mail: ReturnType<typeof buildMail>): Promise<{ rejected: string[] }> {
  let transport: ReturnType<TransportFactory> | undefined;
  try {
    transport = transportFactory(transportOptions(server, cred));
    const info = await transport.sendMail(mail);
    return { rejected: ((info.rejected || []) as unknown[]).map(r => (typeof r === 'string' ? r : String((r as { address?: string })?.address))) };
  } catch (err) {
    const reason = errLineWithout(err, cred.pass);
    throw new SmtpSendError(reason, isTransient(err));
  } finally {
    transport?.close();
  }
}
