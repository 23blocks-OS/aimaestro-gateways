/**
 * The mailbox, read-only. Every folder is opened with EXAMINE and every fetch is BODY.PEEK, so
 * nothing the gateway does can set \Seen, store a flag, move, copy or delete. One TLS connection
 * per poll, certificate checked. The gateway's one write, the APPEND of a missing Sent copy, is in
 * sent-copy.ts (a subclass), never reachable from the poll.
 *
 * Library: imapflow (maintained; streams partial fetches, so a message is never held whole in
 * memory). The bridge's `imap` package is unmaintained since 2017.
 */

import { ImapFlow } from 'imapflow';
import type { Readable } from 'stream';
import type { TokenSource } from './oauth.js';

export interface FolderInfo { uidValidity: number; uidNext: number }

export interface HeaderItem {
  uid: number;
  /** RFC822.SIZE */
  size: number;
  /** The raw header block; null when it is larger than the header cap */
  header: Buffer | null;
}

export interface MailboxClient {
  connect(): Promise<void>;
  /** EXAMINE (read-only) */
  openFolder(folder: string): Promise<FolderInfo>;
  /** The folder with this special-use flag (\Junk), or null */
  specialUse(flag: string): Promise<string | null>;
  /** UIDs above `sinceUid`, ascending, at most `limit` */
  uidsAfter(sinceUid: number, limit: number): Promise<number[]>;
  /** Headers (BODY.PEEK[HEADER], at most maxHeaderBytes) and size for these UIDs, ascending */
  fetchHeaders(uids: number[], maxHeaderBytes: number): Promise<HeaderItem[]>;
  /** UIDs whose Message-ID header is this (for held mail after a UIDVALIDITY change) */
  searchMessageId(messageId: string): Promise<number[]>;
  /** The whole message as a stream (BODY.PEEK[] in chunks), at most maxBytes; null when gone */
  download(uid: number, maxBytes: number): Promise<Readable | null>;
  /** The connection is still usable (an error on one mail is that mail's, not the connection's) */
  alive(): boolean;
  close(): Promise<void>;
}

const LOGOUT_TIMEOUT_MS = 5_000;

export interface ImapAccount {
  host: string;
  port: number;
  username: string;
  password: string;
  /** G1: sign in with XOAUTH2 (an access token from this source) instead of the password */
  token?: TokenSource;
}

/** Test seam: extra TLS options (a test CA). Never set from configuration: TLS is always verified. */
export interface ImapTestOptions { ca?: string | Buffer; servername?: string; logoutTimeoutMs?: number }

export class ImapFlowMailbox implements MailboxClient {
  private client: ImapFlow | null = null;

  constructor(private account: ImapAccount, private test: ImapTestOptions = {}) {}

  /** protected: SentCopyMailbox (sent-copy.ts) adds the one APPEND; this class itself never writes */
  protected get c(): ImapFlow {
    if (!this.client) throw new Error('not connected');
    return this.client;
  }

  async connect(): Promise<void> {
    const token = this.account.token;
    try {
      await this.open(token ? await token.accessToken() : undefined);
    } catch (err) {
      if (!token || !isAuthFailure(err)) throw err;
      // The server refused the access token (revoked early, or the clock is off): renew it once
      this.client?.close();
      await this.open(await token.accessToken(true));
    }
  }

  private async open(accessToken: string | undefined): Promise<void> {
    this.client = new ImapFlow({
      host: this.account.host,
      port: this.account.port,
      secure: true,
      auth: accessToken ? { user: this.account.username, accessToken } : { user: this.account.username, pass: this.account.password },
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2', ...(this.test.ca ? { ca: this.test.ca } : {}), ...(this.test.servername ? { servername: this.test.servername } : {}) },
      logger: false,
      disableAutoIdle: true,
      connectionTimeout: 30_000,
      greetingTimeout: 15_000,
      socketTimeout: 120_000,
    });
    // An idle socket error must not crash the process; the poll sees the failure on its next command
    this.client.on('error', () => {});
    await this.client.connect();
  }

  async openFolder(folder: string): Promise<FolderInfo> {
    const box = await this.c.mailboxOpen(folder, { readOnly: true });
    if (!box.readOnly) throw new Error(`folder ${folder} did not open read-only`);
    return { uidValidity: Number(box.uidValidity), uidNext: box.uidNext };
  }

  async specialUse(flag: string): Promise<string | null> {
    const list = await this.c.list();
    return list.find((f) => f.specialUse === flag)?.path ?? null;
  }

  /** Every folder with its special-use flag (the one-shot check, mailbox-tools.ts) */
  async folders(): Promise<Array<{ path: string; specialUse: string | null }>> {
    return (await this.c.list()).map((f) => ({ path: f.path, specialUse: f.specialUse || null }));
  }

  async uidsAfter(sinceUid: number, limit: number): Promise<number[]> {
    const found = await this.c.search({ uid: `${sinceUid + 1}:*` }, { uid: true });
    // "n:*" always includes the newest message even when its UID is below n
    return (found || []).filter((u) => u > sinceUid).sort((a, b) => a - b).slice(0, limit);
  }

  async fetchHeaders(uids: number[], maxHeaderBytes: number): Promise<HeaderItem[]> {
    if (uids.length === 0) return [];
    const out: HeaderItem[] = [];
    // One byte over the cap tells "too large" from "exactly the cap"
    for await (const m of this.c.fetch(uids.join(','), { uid: true, size: true, bodyParts: [{ key: 'header', start: 0, maxLength: maxHeaderBytes + 1 }] }, { uid: true })) {
      const h = m.headers ?? m.bodyParts?.get('header') ?? null;
      out.push({ uid: m.uid, size: m.size ?? 0, header: h && h.length <= maxHeaderBytes ? h : null });
    }
    return out.sort((a, b) => a.uid - b.uid);
  }

  async searchMessageId(messageId: string): Promise<number[]> {
    const found = await this.c.search({ header: { 'message-id': messageId } }, { uid: true });
    return (found || []).sort((a, b) => a - b);
  }

  async download(uid: number, maxBytes: number): Promise<Readable | null> {
    const d = await this.c.download(String(uid), undefined, { uid: true, maxBytes });
    return d?.content ?? null;
  }

  alive(): boolean {
    return this.client?.usable === true;
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = null;
    if (!c) return;
    // A stalled server may never answer LOGOUT: wait a few seconds, then drop the socket
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([c.logout(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('logout timed out')), this.test.logoutTimeoutMs ?? LOGOUT_TIMEOUT_MS); })]);
    } catch {
      // nothing to do: the socket is closed below
    } finally {
      clearTimeout(timer);
      c.close();
    }
  }
}

/** imapflow marks a refused login; used for the login backoff (spec 3.2). */
export function isAuthFailure(err: unknown): boolean {
  return !!(err && typeof err === 'object' && (err as { authenticationFailed?: boolean }).authenticationFailed);
}
