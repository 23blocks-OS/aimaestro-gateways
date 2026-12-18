/**
 * The gateway's mail health (spec 3.13): the `mail` object of /health, the "healthy" rule the heartbeat obeys, and
 * the open conditions the alarms are raised from. Pure: everything it reads is passed in, so one fixed clock tests it.
 *
 * /health has no token: only mailbox, folder and group names, error codes and config paths appear here. Never an
 * alias, an address, a subject or a configuration value.
 */

import { OAUTH_REVOKED } from './oauth.js';
import { inBusinessHours, localTime, slotIndex } from './imap-schedule.js';
import { SPAM_CURSOR, cursorKey } from './imap-engine.js';
import { HEARTBEAT_DEFAULTS, WATCHDOG_DEFAULTS, type Schedule } from './mail-config.js';
import { configPath, type ImapStatus, type MailboxStatus } from './imap-service.js';
import type { OutboundStatus } from './outbound.js';
import type { CursorState } from './imap-state.js';
import type { GatewayConfig } from './types.js';

/** An SMTP retry older than this means outbound is stalled (rule 6) */
export const RETRY_STALL_MS = 30 * 60_000;
/** A tick only counts as missed once it is this far behind: a poll in progress is not a missed one */
export const TICK_GRACE_MS = 2 * 60_000;

export interface HealthInput {
  now: number;
  config: GatewayConfig;
  smtpMode: 'off' | 'shadow' | 'live';
  /** null: MAIL_IMAP_MODE=off */
  imap: ImapStatus | null;
  outbound: OutboundStatus;
  /** Mandrill deliveries to AI Maestro failing (FailureTracker); null while the last one worked */
  mandrillFailing?: { since: number; lastAt: number } | null;
  heartbeat: { at: string; status: number | null } | null;
  /** When this process started (a value never seen is counted from here) */
  startedAt: number;
}

export type ConditionKind = 'config-error' | 'mailbox-stopped' | 'state-error' | 'polling-failed' | 'cursor-stuck' | 'outbound-stalled' | 'held-full';

/** One open problem. `key` is stable while the problem lasts (one alarm per outage). */
export interface Condition { key: string; kind: ConditionKind; mailbox?: string; detail: string }

/**
 * Slot starts in (fromMs, toMs] of a schedule, counting only those inside its window, stopping at `cap`. Slots are
 * the wall-clock ticks of imap-schedule.ts; a slot's start uses the zone offset at `toMs` (an hour off on a DST day).
 */
export function ticksBetween(fromMs: number, toMs: number, s: Schedule, timeZone: string, bh: { days: number[]; startMin: number; endMin: number } | null, cap: number): number {
  if (toMs <= fromMs) return 0;
  const first = slotIndex(new Date(fromMs), timeZone, s.everyMs) + 1;
  const last = slotIndex(new Date(toMs), timeZone, s.everyMs);
  const offset = localTime(new Date(toMs), timeZone).offsetMs;
  // shortcut: a gap longer than 200,000 slots (139 days of 1-minute ticks) counts as over any threshold
  if (last - first > 200_000) return cap;
  let n = 0;
  for (let k = first; k <= last && n < cap; k++) {
    if (!s.window || (bh && inBusinessHours(new Date(k * s.everyMs - offset), timeZone, bh))) n++;
  }
  return n;
}

interface CursorView { key: string; folder: string; group: string; schedule: Schedule; c: CursorState | undefined }

/** Every cursor a mailbox should have: its groups in its folder, and its spam folder unless ignored. */
function cursorsOf(m: MailboxStatus, schedules: Record<string, Schedule>): CursorView[] {
  const out: CursorView[] = m.cfg.groups.map((g) => {
    const key = cursorKey(m.cfg.folder, g.name);
    return { key, folder: m.cfg.folder, group: g.name, schedule: schedules[g.schedule], c: m.st?.cursors[key] };
  });
  if (m.cfg.spam.mode !== 'ignore') {
    const c = m.st?.cursors[SPAM_CURSOR];
    out.push({ key: SPAM_CURSOR, folder: c?.folder ?? 'spam', group: SPAM_CURSOR, schedule: m.cfg.spam.schedule, c });
  }
  return out;
}

const ms = (iso: string | null | undefined): number | null => (iso ? new Date(iso).getTime() : null);
const pendingOf = (c: CursorState | undefined): number => (c ? Math.max(0, (c.highestUid ?? c.lastUid) - c.lastUid) : 0);

/** The open problems the alarms are raised from (spec 3.13 alarm table); also healthy rules 1, 4 and 6. */
export function conditions(i: HealthInput): Condition[] {
  const out: Condition[] = [];
  const imapCfg = i.config.routing.imap;
  const within = i.config.routing.heartbeat?.healthyWithinMs ?? HEARTBEAT_DEFAULTS.healthyWithinMs;
  const wd = i.config.routing.timers?.watchdog ?? WATCHDOG_DEFAULTS;

  if (i.config.platformError) out.push({ key: 'config-error:platform', kind: 'config-error', detail: `config-error at ${configPath(i.config.platformError)}` });
  if (imapCfg?.error) out.push({ key: 'config-error:imap', kind: 'config-error', detail: `config-error at ${configPath(imapCfg.error)}` });
  for (const [name, why] of Object.entries(imapCfg?.mailboxErrors ?? {})) {
    out.push({ key: `mailbox-stopped:${name}`, kind: 'mailbox-stopped', mailbox: name, detail: `config-error at ${configPath(why)}` });
  }
  // The alias is the key of a send_as entry: the path stops before it (no alias in /health or an alarm)
  if (Object.keys(imapCfg?.sendAsErrors ?? {}).length) out.push({ key: 'config-error:send_as', kind: 'config-error', detail: 'config-error at imap.outbound.send_as' });

  if (i.imap) {
    if (i.imap.stateError) out.push({ key: 'state-error', kind: 'state-error', detail: 'state-error: the IMAP state file and its .bak are unreadable' });
    const sched = imapCfg?.schedules ?? {};
    const tz = imapCfg?.timezone ?? 'UTC';
    const bh = imapCfg?.businessHours ?? null;
    const until = i.now - TICK_GRACE_MS;
    for (const m of i.imap.stateError ? [] : i.imap.mailboxes) {
      if (m.stopped) {
        out.push({ key: `mailbox-stopped:${m.cfg.name}`, kind: 'mailbox-stopped', mailbox: m.cfg.name,
          detail: m.stopped === OAUTH_REVOKED ? 'stopped: the OAuth sign-in was revoked or expired (oauth-revoked)' : 'stopped: no IMAP state while aliases are live (first run refused)' });
        continue;
      }
      const stale: string[] = [];
      for (const v of cursorsOf(m, sched)) {
        if (!v.schedule) continue;
        const lastOk = Math.max(ms(v.c?.lastPollOkAt) ?? 0, i.imap.startedAt);
        if (ticksBetween(lastOk, until, v.schedule, tz, bh, wd.pollStaleAfter) >= wd.pollStaleAfter) stale.push(v.key);
        if (pendingOf(v.c) > 0) {
          const moved = Math.max(ms(v.c?.cursorMovedAt) ?? 0, i.imap.startedAt);
          if (ticksBetween(moved, until, v.schedule, tz, bh, wd.cursorStuckAfter) >= wd.cursorStuckAfter) {
            out.push({ key: `cursor-stuck:${m.cfg.name}:${v.key}`, kind: 'cursor-stuck', mailbox: m.cfg.name, detail: `cursor of ${v.key} has not moved for ${wd.cursorStuckAfter} ticks with ${pendingOf(v.c)} mail waiting` });
          }
        }
      }
      const paused = m.loginPausedUntil && new Date(m.loginPausedUntil).getTime() > i.now;
      if (paused || stale.length) {
        out.push({
          key: `polling-failed:${m.cfg.name}`, kind: 'polling-failed', mailbox: m.cfg.name,
          detail: [paused ? 'login refused 3 times in a row: login backoff' : '', stale.length ? `no successful poll for ${wd.pollStaleAfter} ticks: ${stale.join(', ')}` : ''].filter(Boolean).join('; '),
        });
      }
    }
  }

  if (i.smtpMode !== 'off') {
    const read = i.outbound.lastReadOkAt ?? i.startedAt;
    const why: string[] = [];
    if (i.now - read > within) why.push('outbound requests not read');
    if (i.outbound.oldestRetryAt !== null && i.now - i.outbound.oldestRetryAt > RETRY_STALL_MS) why.push('an SMTP retry is older than 30 minutes');
    if (why.length) out.push({ key: 'outbound-stalled', kind: 'outbound-stalled', detail: why.join('; ') });
  }
  return out;
}

export interface MailHealth {
  healthy: boolean;
  /** Which rules fail (codes and names only) */
  reasons: string[];
  errors: Array<{ path: string; code: string }>;
  mailboxes: Record<string, unknown>;
  outbound: { mode: string; lastReadOkAt: string | null; retryBacklog: number; oldestRetrySeconds: number | null };
  heartbeat: { at: string; status: number | null } | null;
}

const iso = (n: number | null | undefined) => (n ? new Date(n).toISOString() : null);

/** The `mail` object of /health, with `healthy` by the rule in spec 3.13. */
export function mailHealth(i: HealthInput, conds = conditions(i)): MailHealth {
  const reasons: string[] = [];
  const imapCfg = i.config.routing.imap;
  const within = i.config.routing.heartbeat?.healthyWithinMs ?? HEARTBEAT_DEFAULTS.healthyWithinMs;
  const tz = imapCfg?.timezone ?? 'UTC';
  const bh = imapCfg?.businessHours ?? null;

  // Rule 1: the configuration is valid (file level and mailbox level)
  const errors = conds.filter((c) => c.kind === 'config-error' || (c.kind === 'mailbox-stopped' && c.detail.startsWith('config-error')))
    .map((c) => ({ path: c.detail.replace(/^config-error at /, ''), code: 'config-error' }));
  if (errors.length) reasons.push('config-error');

  const mailboxes: Record<string, unknown> = {};
  for (const [name, why] of Object.entries(imapCfg?.mailboxErrors ?? {})) {
    mailboxes[name] = { state: 'config-error', errors: [{ path: configPath(why), code: 'config-error' }] };
  }
  const running = i.imap?.stateError ? [] : (i.imap?.mailboxes ?? []);
  for (const m of i.imap?.stateError ? (i.imap.mailboxes) : []) mailboxes[m.cfg.name] = { state: 'state-error', errors: [{ path: 'state', code: 'state-error' }] };
  if (!i.imap) for (const m of imapCfg?.mailboxes ?? []) mailboxes[m.name] = { state: 'off', errors: [] };
  if (i.imap?.stateError) reasons.push('state-error');

  for (const m of running) {
    const st = m.st;
    const lastLogin = ms(st?.login.lastOkAt);
    // Rule 2: a successful login within healthy_poll_within
    if (lastLogin === null || i.now - lastLogin > within) reasons.push(`login-stale:${m.cfg.name}`);
    const groups: Record<string, unknown> = {};
    for (const v of cursorsOf(m, imapCfg?.schedules ?? {})) {
      const pending = pendingOf(v.c);
      const moved = ms(v.c?.cursorMovedAt);
      groups[v.key] = {
        lastPollOkAt: v.c?.lastPollOkAt ?? null,
        cursorAgeSeconds: pending > 0 && moved !== null ? Math.max(0, Math.round((i.now - moved) / 1000)) : 0,
        pendingUids: pending,
        cursor: v.c?.lastUid ?? null,
      };
      // Rule 3: a group whose window is open (and was open one limit ago: it did not just open) polled within the limit
      if (!v.schedule) continue;
      const limit = Math.max(within, 2 * v.schedule.everyMs);
      const open = (t: number) => !v.schedule.window || (!!bh && inBusinessHours(new Date(t), tz, bh));
      const lastPoll = ms(v.c?.lastPollOkAt);
      if (open(i.now) && open(i.now - limit) && (lastPoll === null || i.now - lastPoll > limit)) reasons.push(`poll-stale:${m.cfg.name}:${v.key}`);
    }
    const dead24 = (st?.deadLetters ?? []).filter((d) => i.now - new Date(d.at).getTime() <= 24 * 3_600_000).length;
    const paused = m.loginPausedUntil && new Date(m.loginPausedUntil).getTime() > i.now;
    const backoff = m.backoffUntil !== null && m.backoffUntil > i.now;
    mailboxes[m.cfg.name] = {
      state: m.stopped ? 'stopped' : paused || backoff ? 'login-backoff' : i.imap!.mode === 'shadow' ? 'shadow' : 'ok',
      errors: m.stopped ? [m.stopped === OAUTH_REVOKED ? { path: 'login', code: OAUTH_REVOKED } : { path: 'state', code: 'first-run-refused' }]
        : paused ? [{ path: 'login', code: 'login-refused' }] : backoff ? [{ path: 'connection', code: 'network-error' }] : [],
      lastLoginOkAt: st?.login.lastOkAt ?? null,
      deadLetters24h: dead24,
      deadLettersOpen: st?.deadLetters.length ?? 0,
      heldOpen: st?.held.length ?? 0,
      alarmsOpen: conds.filter((c) => c.mailbox === m.cfg.name).length,
      groups,
    };
  }

  // Rule 4: no cursor-stuck, polling-failed, mailbox-stopped or state-error alarm open
  for (const c of conds) {
    if (c.kind === 'cursor-stuck' || c.kind === 'polling-failed' || (c.kind === 'mailbox-stopped' && !c.detail.startsWith('config-error'))) reasons.push(c.key);
  }

  // Rule 5: no delivery to AI Maestro failing for longer than healthy_poll_within (and still failing: a failure no
  // retry follows, such as one Mandrill mail, stops counting once it is older than the limit)
  const failing = [i.imap?.deliveryFailing, i.mandrillFailing].filter((x): x is { since: number; lastAt: number } => !!x);
  if (failing.some((f) => i.now - f.since > within && i.now - f.lastAt <= within)) reasons.push('delivery-failing');

  // Rule 6: outbound read recently, no SMTP retry older than 30 minutes (only when SMTP is not off)
  if (conds.some((c) => c.kind === 'outbound-stalled')) reasons.push('outbound-stalled');

  return {
    healthy: reasons.length === 0,
    reasons,
    errors,
    mailboxes,
    outbound: {
      mode: i.smtpMode,
      lastReadOkAt: iso(i.outbound.lastReadOkAt),
      retryBacklog: i.outbound.retryBacklog,
      oldestRetrySeconds: i.outbound.oldestRetryAt === null ? null : Math.round((i.now - i.outbound.oldestRetryAt) / 1000),
    },
    heartbeat: i.heartbeat,
  };
}

/**
 * What this version answers, by name: AI Maestro gates its Settings → Email page on these (lib/email-gateway.ts
 * hasFeature, the pinned release's `features`). Add a name with each feature AI Maestro may rely on.
 */
export const FEATURES = [
  'credentials-fd', 'validate-routing', 'reload', 'check-mailbox', 'test-send', 'sender-identity', 'send-cap', 'optional-authserv',
  'send-mode', 'attachments-amp', 'oauth', 'starttls',
] as const;

/** The /health answer. It has no token: counts and states only; addresses, the AI Maestro URL and tenants are in /api/config */
export function healthBody(config: GatewayConfig, imap: unknown, mail: MailHealth, now = new Date()): Record<string, unknown> {
  return {
    status: 'ok',
    service: 'email-gateway',
    protocol: 'AMP',
    features: FEATURES,
    routes: Object.keys(config.routing.routes).length,
    defaults: Object.keys(config.routing.defaults).length,
    imap,
    mail,
    timestamp: now.toISOString(),
  };
}

