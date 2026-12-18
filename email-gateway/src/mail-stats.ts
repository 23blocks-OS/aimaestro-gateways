/**
 * Per-mailbox numbers for the token-protected `/api/stats` (G6 b, G12, G14). Counts, aliases and states only: no
 * subject, body, sender or recipient address. `/health` (no token) never carries these.
 */

import { readLedger, sumCounters, type LedgerEntry } from './timers.js';
import { sentCopyOf } from './outbound.js';
import { OAUTH_REVOKED } from './oauth.js';
import type { ImapStatus } from './imap-service.js';
import type { CursorState } from './imap-state.js';
import type { GatewayConfig } from './types.js';

export const DAY_MS = 24 * 3_600_000;
const RECENT_SENDS = 20;

/** The mailbox an SMTP ledger line went through (lines from before 0.2.18 carry none: their alias's send_as says) */
function ledgerMailbox(config: GatewayConfig, e: LedgerEntry): string | undefined {
  return e.mailbox ?? config.routing.imap?.sendAs[e.alias]?.mailbox;
}

/** Mails and recipients a mailbox sent by SMTP in these ledger lines (a failed send is not counted) */
export function sentThrough(config: GatewayConfig, ledger: LedgerEntry[], mailbox: string): { mails: number; recipients: number } {
  const ok = ledger.filter((e) => e.transport === 'smtp' && (e.status === 'sent' || e.status === 'partial') && ledgerMailbox(config, e) === mailbox);
  return { mails: ok.length, recipients: ok.reduce((n, e) => n + (Number.isInteger(e.recipients) ? e.recipients! : 1), 0) };
}

/** Counter kind -> alias -> n. Labels may list several aliases ("a,b"); unmatched mail is "default" */
function perAlias(c: Record<string, number>, kind: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, n] of Object.entries(c)) {
    const [k, label = ''] = key.split(':');
    if (k !== kind) continue;
    for (const a of (label === 'none' ? 'default' : label || 'default').split(',')) out[a] = (out[a] ?? 0) + n;
  }
  return out;
}

export type LiveState = 'accepted' | 'refused' | 'waiting';

export interface MailboxStats {
  /** Why the mailbox is stopped until a restart: oauth-revoked (sign in again) or first-run-refused; null while it runs */
  error: string | null;
  last24h: { mailsSent: number; recipientsSent: number; imapBytesRead: number };
  maxSendsPerDay: number | null;
  /** Mail that would have been delivered to an alias that is not live (Trial), last 24 hours */
  trial: Record<string, number>;
  /** Spoofed mail set aside, last 24 hours */
  quarantined: Record<string, number>;
  /** G5: sends checked and not sent (shadow send mode) per alias, last 24 hours */
  shadowSends: Record<string, number>;
  /** Mail counted in the spam folder (spam.mode count), last 24 hours */
  spamFolder: Record<string, number>;
  /** Each live_aliases entry: taken, refused (its from_uid was already passed), or waiting for its group's next check */
  liveAliases: Array<{ alias: string; folder: string; fromUid: number; untilUid: number | null; state: LiveState }>;
  /** The newest SMTP sends of the last 24 hours, oldest first */
  recentSends: Array<{ time: string; alias: string; status: string; sentCopy: string | null }>;
}

export function mailStats(config: GatewayConfig, imap: ImapStatus | null, nowMs: number): Record<string, MailboxStats> {
  const from = nowMs - DAY_MS;
  const all = readLedger(config.stateDir, from, true);
  const ledger = all.filter((e) => e.status !== 'shadow');
  const shadow = all.filter((e) => e.status === 'shadow');
  const out: Record<string, MailboxStats> = {};
  for (const cfg of config.routing.imap?.mailboxes ?? []) {
    const status = imap?.mailboxes.find((m) => m.cfg.name === cfg.name);
    const st = status?.st ?? null;
    const c = st ? sumCounters(st.counters, from, nowMs) : {};
    const sent = sentThrough(config, ledger, cfg.name);
    const cursors = Object.entries(st?.cursors ?? {}) as Array<[string, CursorState]>;
    out[cfg.name] = {
      // The credential itself: a send can find the revoked sign-in while IMAP is off
      error: config.mailboxCredentials[cfg.credential]?.token?.revoked || status?.stopped === OAUTH_REVOKED ? OAUTH_REVOKED : status?.stopped ? 'first-run-refused' : null,
      last24h: { mailsSent: sent.mails, recipientsSent: sent.recipients, imapBytesRead: c['imap-bytes'] ?? 0 },
      maxSendsPerDay: cfg.limits.maxSendsPerDay,
      trial: perAlias(c, 'not-live'),
      quarantined: perAlias(c, 'spoofed'),
      shadowSends: shadow.filter((e) => ledgerMailbox(config, e) === cfg.name)
        .reduce<Record<string, number>>((o, e) => ({ ...o, [e.alias]: (o[e.alias] ?? 0) + 1 }), {}),
      spamFolder: perAlias(c, 'spam'),
      liveAliases: cfg.liveAliases.map((l) => {
        // The entry is keyed by the folder's UIDVALIDITY (imap-engine liveKey): the one its cursor reads now
        const uv = cursors.find(([k, cur]) => k.startsWith(`${l.folder}#`) || cur.folder === l.folder)?.[1].uidValidity;
        const key = `${l.folder}|${l.alias}|${l.fromUid}|${uv}`;
        const state: LiveState = uv == null ? 'waiting' : st!.liveRefused.includes(key) ? 'refused' : st!.liveAccepted.includes(key) ? 'accepted' : 'waiting';
        return { alias: l.alias, folder: l.folder, fromUid: l.fromUid, untilUid: l.untilUid, state };
      }),
      recentSends: ledger.filter((e) => e.transport === 'smtp' && ledgerMailbox(config, e) === cfg.name).slice(-RECENT_SENDS)
        .map((e) => ({ time: e.time, alias: e.alias, status: e.status, sentCopy: sentCopyOf(e.ampMessageId) ?? null })),
    };
  }
  return out;
}
