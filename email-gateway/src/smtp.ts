/**
 * SMTP send-as transport (spec IMAP-SMTP-TIMERS-SPEC.md, 3.7).
 *
 * The gateway logs in to the company mailbox and sends with `From:` set to one of its aliases. Which aliases
 * exist, and which agents may use each, comes from `imap.outbound.send_as` in routing.yaml; the mailbox login
 * comes from `mailboxes.<name>` in the credentials file. Neither is cached: both are read when a request is
 * handled, so a routing reload or a rotated app password takes effect at the next poll.
 */

import { createHash, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import nodemailer from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js';
import { parse as parseYaml } from 'yaml';
import { errLine } from './log-hygiene.js';

export type SmtpMode = 'off' | 'shadow' | 'live';

export function smtpMode(value = process.env.MAIL_SMTP_MODE): SmtpMode {
  const v = (value || 'off').trim().toLowerCase();
  if (v === 'shadow' || v === 'live' || v === 'off') return v;
  console.warn(`[SMTP] MAIL_SMTP_MODE="${value}" is not off, shadow or live - SMTP is off`);
  return 'off';
}

export interface SendAsEntry {
  mailbox: string;
  agents: string[];
}

export interface SmtpServer {
  host: string;
  port: number;
}

export interface SmtpMailbox {
  /** null: the mailbox has no `smtp`, so nothing can be sent through it */
  smtp: SmtpServer | null;
  /** key under `mailboxes:` in the credentials file */
  credential: string | null;
  /** aliases (lower case) live on the gateway: in `live_aliases` and not rolled back (no `until_uid`) */
  liveAliases: Set<string>;
}

export interface SmtpSettings {
  /** alias (lower case) -> entry */
  sendAs: Record<string, SendAsEntry>;
  mailboxes: Record<string, SmtpMailbox>;
}

function readYaml(file: string): any {
  try {
    return parseYaml(readFileSync(file, 'utf-8'));
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * The send-as part of routing.yaml (spec 3.9): `imap.outbound.send_as`, and per mailbox `smtp`, `credential` and
 * `live_aliases`. Full validation of the file is `validateMailConfig`'s job; this reads only what sending needs.
 */
export function smtpSettingsFrom(routing: any): SmtpSettings {
  const sendAs: Record<string, SendAsEntry> = {};
  const mailboxes: Record<string, SmtpMailbox> = {};
  for (const [alias, raw] of Object.entries(routing?.imap?.outbound?.send_as || {})) {
    const e = raw as any;
    if (typeof e?.mailbox !== 'string' || !Array.isArray(e?.agents)) {
      throw new Error(`imap.outbound.send_as."${alias}": needs mailbox and agents`);
    }
    sendAs[alias.toLowerCase()] = {
      mailbox: e.mailbox,
      agents: e.agents.filter((a: unknown) => typeof a === 'string').map((a: string) => a.toLowerCase()),
    };
  }
  for (const [name, raw] of Object.entries(routing?.imap?.mailboxes || {})) {
    const m = raw as any;
    const live = (Array.isArray(m?.live_aliases) ? m.live_aliases : [])
      .filter((l: any) => typeof l?.alias === 'string' && l.until_uid == null)
      .map((l: any) => l.alias.toLowerCase());
    mailboxes[name] = {
      // Implicit TLS: a STARTTLS port (587) by mistake fails as a TLS error, which is permanent (isTransient).
      smtp: typeof m?.smtp?.host === 'string' && Number.isInteger(m?.smtp?.port) ? { host: m.smtp.host, port: m.smtp.port } : null,
      credential: typeof m?.credential === 'string' ? m.credential : null,
      liveAliases: new Set(live),
    };
  }
  return { sendAs, mailboxes };
}

export function loadSmtpSettings(routingFile: string): SmtpSettings {
  return smtpSettingsFrom(readYaml(routingFile));
}

export interface SmtpCredential {
  user: string;
  pass: string;
}

/**
 * The one place the transport gets its login. App password today; XOAUTH2 (F001) replaces only this function.
 */
export function smtpCredential(credentialsFile: string, credential: string): SmtpCredential | null {
  let m: any;
  try {
    m = readYaml(credentialsFile)?.mailboxes?.[credential];
  } catch {
    // A YAML error quotes the bad line, which can hold a password: a fixed message only.
    throw new Error('credentials file unreadable');
  }
  if (typeof m?.username !== 'string' || typeof m?.app_password !== 'string' || !m.username || !m.app_password) {
    return null;
  }
  return { user: m.username, pass: m.app_password };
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
  attachments?: { type: string; name: string; content: string }[];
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
    references: mail.inReplyTo || undefined,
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
    const reason = errLine(err).split(cred.pass).join('***');
    throw new SmtpSendError(reason, isTransient(err));
  } finally {
    transport?.close();
  }
}
