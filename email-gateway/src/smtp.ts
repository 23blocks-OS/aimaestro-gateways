/**
 * SMTP send-as transport (spec IMAP-SMTP-TIMERS-SPEC.md, 3.7).
 *
 * The gateway logs in to the company mailbox and sends with `From:` set to one of its aliases. Which aliases exist,
 * and which agents may use each, is `imap.outbound.send_as` in routing.yaml, validated by mail-config.ts.
 */

import { createHash, randomUUID } from 'crypto';
import nodemailer from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js';
import { defaultSmtpSecurity, type MailboxCredential, type SmtpSecurity } from './mail-config.js';
import { credentialSecrets, OAuthError, type TokenSource } from './oauth.js';

export { credentialSecrets };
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
  /** G9; left out: by port (587 STARTTLS, any other implicit TLS) */
  security?: SmtpSecurity;
}

export interface SmtpCredential {
  user: string;
  pass: string;
  /** G1: XOAUTH2 instead of the password */
  token?: TokenSource;
}

/**
 * The one place the transport gets its login: the mailbox's credential, read from the credentials file at start
 * (config.ts): an app password, or an OAuth sign-in (G1).
 */
export function smtpCredential(credentials: Record<string, MailboxCredential>, credential: string): SmtpCredential | null {
  const c = Object.hasOwn(credentials, credential) ? credentials[credential] : undefined;
  return c ? { user: c.username, pass: c.password, ...(c.token ? { token: c.token } : {}) } : null;
}

/** The access token for one send; renew: the server refused the last one */
export type TokenFn = (renew: boolean) => Promise<string>;

/**
 * Implicit TLS (465), or STARTTLS with TLS required (587, G9): never plain text, the certificate always checked.
 * XOAUTH2 (G1): nodemailer asks provisionCallback for the token (renew=true after a 334 refusal, as Gmail answers).
 * Never log the result: it holds the password.
 */
export function transportOptions(server: SmtpServer, cred: SmtpCredential, tokenFn?: TokenFn): SMTPTransport.Options {
  const starttls = (server.security ?? defaultSmtpSecurity(server.port)) === 'starttls';
  const token = tokenFn ?? (cred.token && ((renew: boolean) => cred.token!.accessToken(renew)));
  return {
    host: server.host,
    port: server.port,
    secure: !starttls,
    // STARTTLS must succeed or the send stops before AUTH: a server that does not offer it is refused
    requireTLS: starttls,
    ignoreTLS: false,
    auth: token
      ? { type: 'OAuth2', user: cred.user, provisionCallback: (_u: string, renew: boolean, cb: (err: Error | null, token?: string) => void) => { token(renew).then((t) => cb(null, t), (e) => cb(e)); } }
      : { user: cred.user, pass: cred.pass },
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
  // XOAUTH2: one renewal per send, whether the server refuses with a 334 challenge (Gmail; nodemailer renews) or
  // with a plain 535 (Microsoft; renewed here, on a new connection: AUTH comes before MAIL, so nothing was sent)
  let renewed = false;
  let forceNext = false;
  const tokenFn: TokenFn | undefined = cred.token && ((renew) => {
    const force = renew || forceNext;
    forceNext = false;
    if (force) renewed = true;
    return cred.token!.accessToken(force);
  });
  const once = async () => {
    let transport: ReturnType<TransportFactory> | undefined;
    try {
      transport = transportFactory(transportOptions(server, cred, tokenFn));
      const info = await transport.sendMail(mail);
      return { rejected: ((info.rejected || []) as unknown[]).map(r => (typeof r === 'string' ? r : String((r as { address?: string })?.address))) };
    } finally {
      transport?.close();
    }
  };
  try {
    try {
      return await once();
    } catch (err) {
      if (!cred.token || renewed || cred.token.revoked || err instanceof OAuthError || (err as { code?: unknown })?.code !== 'EAUTH') throw err;
      forceNext = true;
      return await once();
    }
  } catch (err) {
    // A revoked sign-in is final; the token endpoint out of reach is worth a retry
    if (cred.token?.revoked) throw new SmtpSendError(`oauth-revoked: the sign-in of ${cred.user} was revoked or expired; sign in again`, false);
    const reason = errLineWithout(err, credentialSecrets(cred));
    // The OAuth kind leads the reason (nodemailer replaces the error's code with EAUTH); only an unreachable token
    // endpoint is worth a retry, a refused client (invalid_client) is not
    if (err instanceof OAuthError) throw new SmtpSendError(`${err.kind}: ${reason}`, err.kind === 'oauth-network');
    throw new SmtpSendError(reason, isTransient(err));
  }
}
