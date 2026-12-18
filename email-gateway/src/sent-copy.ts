/**
 * The copy in Sent (G12). After an SMTP send the gateway looks for the mail's Message-ID in the `\Sent` folder and,
 * only when it is missing (Gmail saves its own copy; most providers do not), appends the mail there.
 *
 * This is the gateway's only write to a mailbox: one APPEND of the mail it just sent, into the folder flagged
 * `\Sent`. Never a flag on an existing mail, a move, a copy, a delete or a new folder. The poll's client
 * (imap-client.ts) has no way to write; only this subclass can append.
 */

import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { ImapFlowMailbox, type ImapAccount, type ImapTestOptions } from './imap-client.js';

/** provider: the server saved it; appended: the gateway did; no-sent-folder: none is flagged \Sent; failed: see the log */
export type SentCopy = 'provider' | 'appended' | 'no-sent-folder' | 'failed';

export interface SentFolderClient {
  specialUse(flag: string): Promise<string | null>;
  openFolder(folder: string): Promise<unknown>;
  searchMessageId(messageId: string): Promise<number[]>;
  append(folder: string, raw: Buffer): Promise<void>;
}

export class SentCopyMailbox extends ImapFlowMailbox implements SentFolderClient {
  constructor(account: ImapAccount, test: ImapTestOptions = {}) {
    super(account, test);
  }

  /** \Seen: the person sent it, so it is not "unread" in Sent */
  async append(folder: string, raw: Buffer): Promise<void> {
    await this.c.append(folder, raw, ['\\Seen']);
  }
}

/** A provider may file its own copy a moment after the send: look twice before appending */
export const SENT_RECHECK_MS = 5_000;

export async function ensureSentCopy(
  client: SentFolderClient, raw: () => Promise<Buffer>, messageId: string,
  opts: { recheckMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<Exclude<SentCopy, 'failed'>> {
  const folder = await client.specialUse('\\Sent');
  if (!folder) return 'no-sent-folder';
  const has = async () => {
    await client.openFolder(folder); // EXAMINE again: a fresh view of the folder
    return (await client.searchMessageId(messageId)).length > 0;
  };
  if (await has()) return 'provider';
  await (opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(opts.recheckMs ?? SENT_RECHECK_MS);
  if (await has()) return 'provider';
  await client.append(folder, await raw());
  return 'appended';
}

/** The mail as sent (nodemailer's own composer, so the copy matches what went out; Bcc is not in it) */
export function rawMessage(mail: object): Promise<Buffer> {
  return new MailComposer(mail as ConstructorParameters<typeof MailComposer>[0]).compile().build();
}
