/**
 * What the IMAP transport remembers (spec 3.8): per mailbox, folder and group a cursor
 * { uidValidity, lastUid, retries }, delivery keys (Message-ID, agent), held mail, spoofed
 * records, dead letters and day counters.
 *
 * Written as a temp file then renamed, mode 0600, the previous version kept as .bak. An unreadable
 * file NEVER starts fresh (fresh means first run, which skips everything since the last good
 * cursor): .bak is tried, and if that fails too the store refuses to load and IMAP stays stopped.
 */

import fs from 'fs';
import path from 'path';
import type { RouteResult } from './router.js';

export interface CursorState {
  /** The folder this cursor reads; another folder means a new cursor (first-run rule) */
  folder?: string | null;
  uidValidity: number | null;
  lastUid: number;
  /** UID -> failed delivery attempts */
  retries: Record<string, number>;
  lastSlot: number | null;
  lastRunAt: string | null;
  lastPollOkAt: string | null;
  /** The highest UID the last poll saw (pendingUids = highestUid - lastUid, spec 3.13) */
  highestUid?: number;
  /** When the cursor last moved or was caught up (cursor-stuck alarm, cursorAgeSeconds) */
  cursorMovedAt?: string | null;
}

export interface HeldRecord {
  /** "<Message-ID or uid key>|<agent address>": the delivery key it gets once delivered */
  key: string;
  folder: string;
  /** From the spam folder (spam.mode: deliver) */
  spam: boolean;
  uidValidity: number;
  uid: number;
  messageId: string | null;
  alias: string;
  target: RouteResult;
  heldAt: string;
  attempts: number;
}

export interface SpoofRecord { folder: string; uid: number; messageIdHash: string; alias: string; senderDomain: string; reason: string; at: string }
export interface DeadLetter { folder: string; uid: number; messageIdHash: string; reason: string; at: string; group?: string }

export interface MailboxState {
  /** host the cursors belong to: another host resets them (first-run rule) */
  host: string | null;
  cursors: Record<string, CursorState>;
  /** "<Message-ID>|<agent address>" -> when delivered (ms) */
  delivered: Record<string, number>;
  held: HeldRecord[];
  spoofed: SpoofRecord[];
  deadLetters: DeadLetter[];
  /** "YYYY-MM-DDTHH" (UTC hour) -> counter name -> n (for the postmaster digest's last 24 hours) */
  counters: Record<string, Record<string, number>>;
  /** live_aliases entries (folder|alias|from_uid|uidvalidity) taken, and refused because their cursor had passed from_uid */
  liveAccepted: string[];
  liveRefused: string[];
  /** urgent_rules: per alias and rule, the mails made urgent in the last hour (mail key, time) */
  urgentHits: Record<string, Array<{ key: string; at: number; urgent?: false }>>;
  /** "<folder>|<uidvalidity>|<uid>" -> polls whose body read stalled the connection (max_body_timeouts) */
  bodyTimeouts: Record<string, number>;
  /** lastOkAt: the last successful login (spec 3.13 healthy rule 2) */
  login: { failures: number; pausedUntil: string | null; lastOkAt?: string | null };
}

export interface ImapState {
  version: 1;
  mailboxes: Record<string, MailboxState>;
}

export const DELIVERED_TTL_MS = 30 * 24 * 3600 * 1000;
export const DELIVERED_MAX = 5000;
/** Dead letters kept per mailbox (spoofed records: max_spoofed_records, trimmed where they are added) */
const RECORDS_MAX = 1000;
/** Hourly counter buckets kept: 8 days */
const COUNTER_BUCKETS = 8 * 24;

export class StateCorruptError extends Error {}

export function emptyCursor(): CursorState {
  return { uidValidity: null, lastUid: 0, retries: {}, lastSlot: null, lastRunAt: null, lastPollOkAt: null };
}

export function emptyMailbox(): MailboxState {
  return { host: null, cursors: {}, delivered: {}, held: [], spoofed: [], deadLetters: [], counters: {}, liveAccepted: [], liveRefused: [], urgentHits: {}, bodyTimeouts: {}, login: { failures: 0, pausedUntil: null } };
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Throws StateCorruptError for anything that is not a version-1 state; never guesses a cursor. */
export function validateState(raw: unknown): ImapState {
  if (!isObj(raw) || raw.version !== 1 || !isObj(raw.mailboxes)) throw new StateCorruptError('not a version 1 IMAP state');
  for (const [name, mb] of Object.entries(raw.mailboxes)) {
    if (!isObj(mb) || !isObj(mb.cursors) || !isObj(mb.delivered) || !Array.isArray(mb.held)) throw new StateCorruptError(`mailbox ${name} is malformed`);
    for (const [k, c] of Object.entries(mb.cursors)) {
      if (!isObj(c) || !Number.isInteger(c.lastUid) || c.lastUid < 0 || !(c.uidValidity === null || Number.isInteger(c.uidValidity)) || !isObj(c.retries)) {
        throw new StateCorruptError(`cursor ${name}/${k} is malformed`);
      }
    }
    const fresh = emptyMailbox();
    raw.mailboxes[name] = { ...fresh, ...mb, login: { ...fresh.login, ...(isObj(mb.login) ? mb.login : {}) } };
  }
  return raw as ImapState;
}

export class StateStore {
  readonly file: string;
  state: ImapState;
  /** Set when the main file was bad and .bak was used */
  recoveredFromBak = false;
  /** Only a main file known to be good is copied to .bak (a corrupt one must never replace a good .bak) */
  private mainGood = false;

  /** Throws StateCorruptError when both the file and its .bak are unreadable. */
  constructor(dir: string) {
    this.file = path.join(dir, 'imap-state.json');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const main = this.read(this.file);
    if (main.ok) {
      this.state = main.state;
      this.mainGood = true;
      return;
    }
    const bak = this.read(`${this.file}.bak`);
    if (main.missing && !bak.ok && bak.missing) {
      this.state = { version: 1, mailboxes: {} }; // a real first run: there never was a file
      return;
    }
    if (bak.ok) {
      console.error(`[IMAP] State file ${this.file} ${main.missing ? 'is missing' : 'is unreadable'}; using ${this.file}.bak`);
      this.state = bak.state;
      this.recoveredFromBak = true;
      return;
    }
    throw new StateCorruptError(
      `IMAP state ${this.file} and its .bak are unreadable (${main.error}; ${bak.error}). IMAP stays stopped. ` +
      'Delete both files to accept a first run (mail that arrived since the last good cursor is then not announced).',
    );
  }

  private read(file: string): { ok: true; state: ImapState } | { ok: false; missing: boolean; error: string } {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err: any) {
      return { ok: false, missing: err.code === 'ENOENT', error: err.code === 'ENOENT' ? 'missing' : err.message };
    }
    try {
      return { ok: true, state: validateState(JSON.parse(text)) };
    } catch (err) {
      return { ok: false, missing: false, error: (err as Error).message };
    }
  }

  mailbox(name: string): MailboxState {
    return (this.state.mailboxes[name] ??= emptyMailbox());
  }

  /** Save now: temp file, fsync, keep the old one as .bak, rename into place. */
  save(): void {
    for (const mb of Object.values(this.state.mailboxes)) prune(mb, Date.now());
    const tmp = `${this.file}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(this.state));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (this.mainGood) fs.copyFileSync(this.file, `${this.file}.bak`);
    fs.renameSync(tmp, this.file);
    this.mainGood = true;
  }
}

export function prune(mb: MailboxState, nowMs: number): void {
  const cutoff = nowMs - DELIVERED_TTL_MS;
  let entries = Object.entries(mb.delivered).filter(([, at]) => at >= cutoff);
  if (entries.length > DELIVERED_MAX) entries = entries.sort((a, b) => a[1] - b[1]).slice(-DELIVERED_MAX);
  mb.delivered = Object.fromEntries(entries);
  mb.deadLetters = mb.deadLetters.slice(-RECORDS_MAX);
  const days = Object.keys(mb.counters).sort();
  for (const d of days.slice(0, Math.max(0, days.length - COUNTER_BUCKETS))) delete mb.counters[d];
}

export function count(mb: MailboxState, now: Date, key: string, n = 1): void {
  const hour = now.toISOString().slice(0, 13);
  const c = (mb.counters[hour] ??= {});
  c[key] = (c[key] ?? 0) + n;
}

/**
 * The one-time go-live seed (IMAP_SEED_FILE, spec 6): { "<mailbox>": { "<folder>": { uidValidity, lastUid } } }.
 * Used only for a cursor that does not exist yet; null when the file is absent or unreadable (logged).
 */
export function readSeedFile(file: string | undefined): Record<string, Record<string, { uidValidity: number; lastUid: number }>> | null {
  if (!file) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isObj(raw)) throw new Error('not a map');
    for (const [mb, folders] of Object.entries(raw)) {
      if (!isObj(folders)) throw new Error(`${mb} is not a map`);
      for (const [f, c] of Object.entries(folders)) {
        if (!isObj(c) || !Number.isInteger(c.uidValidity) || !Number.isInteger(c.lastUid) || c.lastUid < 0) throw new Error(`${mb}/${f} needs uidValidity and lastUid`);
      }
    }
    return raw as any;
  } catch (err) {
    console.error(`[IMAP] IMAP_SEED_FILE ${file} not used: ${(err as Error).message}`);
    return null;
  }
}
