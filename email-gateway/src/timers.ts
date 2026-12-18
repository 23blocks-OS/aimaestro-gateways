/**
 * Timers and alarms (spec 3.6, 3.13): the urgent watchdog, the daily postmaster digest, the weekly sent report and the
 * monitoring alarms. Each fire is ONE AMP message to an internal agent, through amp-notify.ts. Timer code never sends
 * mail and has no access to a mail transport (a test checks that nothing here imports outbound.ts or smtp.ts).
 *
 * - Live: messages wait in an outbox in timers.json until AI Maestro takes them (the next tick tries again; a message
 *   older than 24 hours is dropped with a log line).
 * - Shadow: everything is computed and logged ("would send ..."); nothing is sent; state lives in STATE_DIR/shadow.
 * - Off (both mail modes off): only the sent ledger is pruned.
 *
 * No subject, no body and no outside address goes into any message or log line here: mailbox, folder, group, alias
 * and agent names, counts, domains, UIDs and ids only.
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { conditions, type Condition, type HealthInput } from './health.js';
import { localTime } from './imap-schedule.js';
import { sendNotice, type Notice } from './amp-notify.js';
import { buildAddress, type RouteResult } from './router.js';
import { HELD_MAX_PER_AGENT } from './imap-engine.js';
import { domainOf, type InboundEmail } from './inbound-email.js';
import { errLine } from './log-hygiene.js';
import type { MailboxState } from './imap-state.js';
import type { MailMode } from './mail-config.js';
import type { GatewayConfig } from './types.js';

export type TimersMode = 'off' | 'shadow' | 'live';

/** Live when either mail transport is live, shadow when either is shadow, otherwise off. */
export function timersMode(imap: MailMode, smtp: MailMode): TimersMode {
  if (imap === 'live' || smtp === 'live') return 'live';
  if (imap === 'shadow' || smtp === 'shadow') return 'shadow';
  return 'off';
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Pending acks older than this are dropped and counted (spec 3.6) */
export const ACK_MAX_AGE_MS = 7 * DAY;
/** The sent ledger keeps 35 days (spec 3.8) */
export const LEDGER_KEEP_MS = 35 * DAY;
/** An outbox message AI Maestro has not taken in this long is dropped */
export const OUTBOX_MAX_AGE_MS = DAY;
const OUTBOX_MAX = 500;
const COUNTER_BUCKETS = 8 * 24;

export interface PendingAck {
  deliveryId: string;
  /** Normalised Message-ID of the urgent mail (no angle brackets, lower case); null: it cannot be acknowledged */
  messageId: string | null;
  alias: string;
  agent: string;
  agentAddress: string;
  senderDomain: string;
  deliveredAt: number;
  escalatedAt: number | null;
}

interface QueuedNotice extends Notice { createdAt: number; kind: string }

/** One dead-letter alarm per mailbox per hour; it lists at most this many mails, and counts the rest */
const DEAD_LETTER_ALARM_EVERY_MS = 60 * 60 * 1000;
const DEAD_LETTER_ALARM_LINES = 10;

interface OpenAlarm { kind: string; mailbox?: string; detail: string; openedAt: number }

export interface TimersState {
  version: 1;
  pendingAcks: PendingAck[];
  /** "YYYY-MM-DDTHH" (UTC) -> name -> n: escalations, dropped acks, alarms raised */
  counters: Record<string, Record<string, number>>;
  /** Local dates (imap.timezone) of the last digest, the last weekly report's slot, the last ledger prune */
  lastDigestDate: string | null;
  lastReportDate: string | null;
  lastPruneDate: string | null;
  alarms: Record<string, OpenAlarm>;
  /** Per mailbox: the dead-letter records already alarmed */
  deadLettersSeen: Record<string, string[]>;
  /** Per mailbox: when the last dead-letter alarm went out, and the dead letters waiting for the next one */
  deadLetterAlarm?: Record<string, { lastAt: number; waiting: string[]; more: number }>;
  /** Per mailbox, host, cursor and folder: the UIDVALIDITY last seen */
  uidValidity: Record<string, number>;
  outbox: QueuedNotice[];
  heartbeat: { at: string; status: number | null } | null;
}

function emptyState(): TimersState {
  return {
    version: 1, pendingAcks: [], counters: {}, lastDigestDate: null, lastReportDate: null, lastPruneDate: null,
    alarms: {}, deadLettersSeen: {}, deadLetterAlarm: {}, uidValidity: {}, outbox: [], heartbeat: null,
  };
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * timers.json: temp file, fsync, the previous version kept as .bak, rename, mode 0600. An unreadable file uses the
 * .bak; if that fails too the timers start empty (logged): nothing here decides what mail is read, so an empty start
 * loses at most a pending ack or repeats a digest.
 */
class TimersStore {
  state: TimersState;
  /** No usable file was found: the current dead letters and UIDVALIDITYs are taken as seen, not alarmed */
  fresh = false;
  private mainGood = false;

  constructor(readonly file: string, log: (l: string) => void) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    } catch (err) {
      log(`[TIMERS] cannot create ${path.dirname(file)} (${errLine(err)}); timer state is not kept`);
    }
    for (const [candidate, isMain] of [[file, true], [`${file}.bak`, false]] as const) {
      try {
        const raw = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        if (!isObj(raw) || raw.version !== 1) throw new Error('not a version 1 timers state');
        for (const k of ['pendingAcks', 'outbox'] as const) if (raw[k] !== undefined && !Array.isArray(raw[k])) throw new Error(`${k} is not a list`);
        for (const k of ['counters', 'alarms', 'deadLettersSeen', 'deadLetterAlarm', 'uidValidity'] as const) if (raw[k] !== undefined && !isObj(raw[k])) throw new Error(`${k} is not an object`);
        this.state = { ...emptyState(), ...raw };
        this.mainGood = isMain;
        if (!isMain) log(`[TIMERS] ${file} is unreadable; using its .bak`);
        return;
      } catch (err: any) {
        if (isMain && err?.code !== 'ENOENT') log(`[TIMERS] ${file} is unreadable (${errLine(err)})`);
      }
    }
    if (fs.existsSync(file) || fs.existsSync(`${file}.bak`)) log('[TIMERS] Timer state unreadable: starting empty (pending acks are lost; current dead letters are not alarmed again)');
    this.state = emptyState();
    this.fresh = true;
  }

  save(): void {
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

/** Local calendar date "YYYY-MM-DD" in a time zone */
export function localDate(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** The local date of the most recent daily slot at `atMin` (today if it has passed, else yesterday). */
export function dailySlot(now: Date, timeZone: string, atMin: number): string {
  const today = localDate(now, timeZone);
  return localTime(now, timeZone).minutes >= atMin ? today : addDays(today, -1);
}

/** The local date of the most recent weekly slot (day 0 = Sunday, at `atMin`). */
export function weeklySlot(now: Date, timeZone: string, day: number, atMin: number): string {
  const t = localTime(now, timeZone);
  let back = (t.weekday - day + 7) % 7;
  if (back === 0 && t.minutes < atMin) back = 7;
  return addDays(localDate(now, timeZone), -back);
}

/** Message-IDs in a header value, normalised: "<A@B>" and "a@b" both give "a@b" */
export function messageIds(raw: string | null | undefined): string[] {
  const s = String(raw ?? '');
  const ids = [...s.matchAll(/<([^<>\s]+)>/g)].map((m) => m[1]);
  return (ids.length ? ids : [s.trim()]).map((x) => x.trim().toLowerCase()).filter(Boolean);
}

/** A domain as the digest shows it: something domain-shaped, else a marker (a sender writes its own headers). */
export function shownDomain(raw: string): string {
  const s = String(raw ?? '').toLowerCase();
  return /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(s) ? s : '(unreadable)';
}

export interface LedgerEntry {
  time: string; alias: string; recipientDomain: string; transport: string; status: string;
  /** SMTP sends since 0.2.18: the mailbox and To + Cc + Bcc (G14) */
  mailbox?: string; recipients?: number; ampMessageId?: string;
}

export function ledgerFile(stateDir: string): string {
  return path.join(path.resolve(stateDir), 'sent-ledger.jsonl');
}

/**
 * The sent ledger's entries since `fromMs` (unreadable lines are skipped). Shadow lines (G5: checked, never sent) only
 * with `withShadow`: no report, digest or daily cap counts them as sends.
 */
export function readLedger(stateDir: string, fromMs: number, withShadow = false): LedgerEntry[] {
  let text: string;
  try {
    text = fs.readFileSync(ledgerFile(stateDir), 'utf8');
  } catch {
    return [];
  }
  const out: LedgerEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (isObj(e) && typeof e.time === 'string' && Date.parse(e.time) >= fromMs && (withShadow || e.status !== 'shadow')) out.push(e as LedgerEntry);
    } catch { /* a torn line */ }
  }
  return out;
}

/**
 * Keep the sent ledger to 35 days (spec 3.8): lines older than that, or unreadable, are dropped. Written to a temp file
 * and renamed, mode 0600. Synchronous, so no append from the outbound path can fall between the read and the rename.
 */
export function pruneLedger(stateDir: string, nowMs: number): { kept: number; dropped: number } {
  const file = ledgerFile(stateDir);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { kept: 0, dropped: 0 };
  }
  const lines = text.split('\n').filter((l) => l.trim());
  const keep = lines.filter((l) => {
    try {
      const t = Date.parse(JSON.parse(l).time);
      return Number.isFinite(t) && t >= nowMs - LEDGER_KEEP_MS;
    } catch {
      return false;
    }
  });
  if (keep.length === lines.length) return { kept: keep.length, dropped: 0 };
  fs.writeFileSync(`${file}.tmp`, keep.map((l) => `${l}\n`).join(''), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  return { kept: keep.length, dropped: lines.length - keep.length };
}

/** Sum the hourly buckets that overlap (fromMs, toMs] */
export function sumCounters(counters: Record<string, Record<string, number>>, fromMs: number, toMs: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [hour, c] of Object.entries(counters)) {
    const start = Date.parse(`${hour}:00:00Z`);
    if (!Number.isFinite(start) || start + HOUR <= fromMs || start > toMs) continue;
    for (const [k, n] of Object.entries(c)) out[k] = (out[k] ?? 0) + n;
  }
  return out;
}

const top = (m: Map<string, number>, n: number) => [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n);
const add = (m: Map<string, number>, k: string, n = 1) => m.set(k, (m.get(k) ?? 0) + n);
const fmt = (pairs: Array<[string, number]>) => (pairs.length ? pairs.map(([k, n]) => `${k} ${n}`).join(', ') : 'none');

interface AliasRow { delivered: number; operator: number; external: number; copies: number; spoofed: number; spam: number; notLive: number; bounces: number; complaints: number; urgentCapped: number }
const emptyRow = (): AliasRow => ({ delivered: 0, operator: 0, external: 0, copies: 0, spoofed: 0, spam: 0, notLive: 0, bounces: 0, complaints: 0, urgentCapped: 0 });
const rowText = (r: AliasRow) => `delivered ${r.delivered} (operator ${r.operator}, external ${r.external}), copies ${r.copies}, spoofed ${r.spoofed}, ` +
  `spam folder ${r.spam}, not live ${r.notLive}, bounces ${r.bounces}, complaints ${r.complaints}${r.urgentCapped ? `, urgent over cap ${r.urgentCapped}` : ''}`;

/**
 * The postmaster digest (spec 3.6): counts for the last 24 hours per alias and group, per mailbox totals, SMTP and
 * Mandrill sends, open urgent alerts and alarms. Domains and counts only: no subject, body or outside address.
 */
export function buildDigest(nowMs: number, input: HealthInput, t: TimersState, ledger: LedgerEntry[]): { message: string; context: Record<string, unknown> } {
  const from = nowMs - DAY;
  const lines: string[] = [`Postmaster digest: the 24 hours to ${new Date(nowMs).toISOString()}`];
  const ctx: Record<string, unknown> = { kind: 'digest', from: new Date(from).toISOString(), to: new Date(nowMs).toISOString(), mailboxes: {} };

  for (const m of input.imap?.mailboxes ?? []) {
    const st: MailboxState | null = m.st;
    const c = st ? sumCounters(st.counters, from, nowMs) : {};
    const aliases = [...m.cfg.groups.flatMap((g) => g.aliases), 'default'];
    const rows = new Map<string, AliasRow>(aliases.map((a) => [a, emptyRow()]));
    const row = (a: string) => rows.get(a) ?? rows.set(a, emptyRow()).get(a)!;
    const held = new Map<string, number>();
    const heldDropped = new Map<string, number>();
    const senders = new Map<string, number>();
    const spamSenders = new Map<string, number>();
    const authserv = new Map<string, number>();
    for (const [key, n] of Object.entries(c)) {
      const [kind, a = '', b = ''] = key.split(':');
      // Labels may list several aliases ("a,b"); an unmatched mail is "default"
      const each = (label: string, f: (r: AliasRow) => void) => { for (const x of (label || 'default').split(',')) f(row(x)); };
      if (kind === 'delivered') each(a, (r) => { r.delivered += n; if (b === 'operator') r.operator += n; else r.external += n; });
      else if (kind === 'copy') each(a, (r) => { r.copies += n; });
      else if (kind === 'spoofed') each(a, (r) => { r.spoofed += n; });
      else if (kind === 'not-live') each(a, (r) => { r.notLive += n; });
      else if (kind === 'urgent-capped') each(a, (r) => { r.urgentCapped += n; });
      else if (kind === 'report') each(b, (r) => { if (a === 'bounce') r.bounces += n; else r.complaints += n; });
      else if (kind === 'spam') { each(a === 'none' ? 'default' : a, (r) => { r.spam += n; }); add(spamSenders, shownDomain(b), n); }
      else if (kind === 'held') add(held, a, n);
      else if (kind === 'held-dropped') add(heldDropped, a, n);
      else if (kind === 'sender') add(senders, shownDomain(a), n);
      else if (kind === 'authserv') add(authserv, shownDomain(a), n);
    }
    const group = (g: { name: string; aliases: string[]; isDefault: boolean }) => {
      const sum = emptyRow();
      for (const a of [...g.aliases, ...(g.isDefault ? ['default'] : [])]) {
        const r = rows.get(a);
        if (r) for (const k of Object.keys(sum) as Array<keyof AliasRow>) sum[k] += r[k];
      }
      return sum;
    };
    const heldOpen = new Map<string, number>();
    for (const h of st?.held ?? []) add(heldOpen, h.target.agentName);
    const heldAgents = [...new Set([...held.keys(), ...heldOpen.keys(), ...heldDropped.keys()])].sort();
    lines.push('', `Mailbox ${m.cfg.name}`);
    for (const g of m.cfg.groups) {
      lines.push(`  Group ${g.name}: ${rowText(group(g))}`);
      for (const a of [...g.aliases, ...(g.isDefault ? ['default'] : [])]) lines.push(`    ${a}: ${rowText(rows.get(a)!)}`);
    }
    const totals = {
      deadLetters: c['dead-letter'] ?? 0, deliveryRetries: c['delivery-retry'] ?? 0, uidValidityChanges: c['uidvalidity-changed'] ?? 0,
      loginFailures: c['login-failed'] ?? 0, liveAliasRefused: c['live-alias-refused'] ?? 0, heldGone: c['held-gone'] ?? 0,
      bodyTimedOut: c['body-timeout-headers-only'] ?? 0,
    };
    lines.push(
      `  Dead letters ${totals.deadLetters}, delivery retries ${totals.deliveryRetries}, UIDVALIDITY changes ${totals.uidValidityChanges}, ` +
        `login failures ${totals.loginFailures}, live_aliases refused ${totals.liveAliasRefused}, headers only after body timeouts ${totals.bodyTimedOut}`,
      `  Held (new / open / not recorded): ${heldAgents.length ? heldAgents.map((a) => `${a} ${held.get(a) ?? 0}/${heldOpen.get(a) ?? 0}/${heldDropped.get(a) ?? 0}`).join(', ') : 'none'}` +
        `${totals.heldGone ? `; gone while held ${totals.heldGone}` : ''}`,
      `  Sender domains: ${fmt(top(senders, 20))}`,
      `  Spam folder sender domains: ${fmt(top(spamSenders, 20))}`,
      `  Authserv-ids seen: ${fmt(top(authserv, 20))}`,
    );
    (ctx.mailboxes as Record<string, unknown>)[m.cfg.name] = {
      aliases: Object.fromEntries(rows), groups: Object.fromEntries(m.cfg.groups.map((g) => [g.name, group(g)])), ...totals,
      held: Object.fromEntries(held), heldOpen: Object.fromEntries(heldOpen), heldNotRecorded: Object.fromEntries(heldDropped),
      senderDomains: Object.fromEntries(top(senders, 20)), spamSenderDomains: Object.fromEntries(top(spamSenders, 20)), authservIds: Object.fromEntries(authserv),
    };
  }

  // Outbound, both transports, from the sent ledger
  const sent = new Map<string, { smtpSent: number; smtpFailed: number; mandrillSent: number; mandrillFailed: number }>();
  for (const e of ledger) {
    if (Date.parse(e.time) < from) continue;
    const r = sent.get(e.alias) ?? { smtpSent: 0, smtpFailed: 0, mandrillSent: 0, mandrillFailed: 0 };
    const ok = e.status !== 'failed';
    if (e.transport === 'smtp') { if (ok) r.smtpSent++; else r.smtpFailed++; } else if (ok) r.mandrillSent++; else r.mandrillFailed++;
    sent.set(e.alias, r);
  }
  lines.push('', 'Sent (last 24 hours):');
  if (!sent.size) lines.push('  none');
  for (const [alias, r] of [...sent.entries()].sort()) lines.push(`  ${alias}: SMTP sent ${r.smtpSent}, failed ${r.smtpFailed}; Mandrill sent ${r.mandrillSent}, failed ${r.mandrillFailed}`);
  ctx.sent = Object.fromEntries(sent);

  const open = t.pendingAcks.filter((p) => p.escalatedAt !== null);
  lines.push('', `Open urgent alerts: ${open.length}`);
  for (const p of open) lines.push(`  ${p.alias} -> ${p.agent}, arrived ${new Date(p.deliveredAt).toISOString()}, delivery ${p.deliveryId}`);
  ctx.openUrgent = open.map((p) => ({ alias: p.alias, agent: p.agent, arrivedAt: new Date(p.deliveredAt).toISOString(), deliveryId: p.deliveryId }));

  const tc = sumCounters(t.counters, from, nowMs);
  const raised = Object.entries(tc).filter(([k]) => k.startsWith('alarm:')).map(([k, n]) => [k.slice(6), n] as [string, number]);
  lines.push(`Alarms raised: ${fmt(raised.sort())}; open now: ${Object.keys(t.alarms).length ? Object.keys(t.alarms).sort().join(', ') : 'none'}`);
  lines.push(`Urgent escalations: ${tc.escalated ?? 0}; unanswered urgent mail dropped after 7 days: ${tc['acks-dropped'] ?? 0}`);
  ctx.alarmsRaised = Object.fromEntries(raised);
  ctx.alarmsOpen = Object.keys(t.alarms).sort();
  return { message: lines.join('\n'), context: ctx };
}

/** The weekly sent report (spec 3.6): per alias, sent and failed per transport, top 10 recipient domains. */
export function buildSentReport(nowMs: number, ledger: LedgerEntry[]): { message: string; context: Record<string, unknown> } {
  const from = nowMs - 7 * DAY;
  const per = new Map<string, { transports: Record<string, { sent: number; partial: number; failed: number }>; domains: Map<string, number> }>();
  for (const e of ledger) {
    if (Date.parse(e.time) < from) continue;
    const r = per.get(e.alias) ?? { transports: {} as Record<string, { sent: number; partial: number; failed: number }>, domains: new Map<string, number>() };
    const tr = (r.transports[e.transport] ??= { sent: 0, partial: 0, failed: 0 });
    if (e.status === 'sent') tr.sent++; else if (e.status === 'partial') tr.partial++; else tr.failed++;
    add(r.domains, shownDomain(e.recipientDomain));
    per.set(e.alias, r);
  }
  const lines = [`Sent report: the 7 days to ${new Date(nowMs).toISOString()}`];
  if (!per.size) lines.push('No mail sent.');
  const ctx: Record<string, unknown> = {};
  for (const [alias, r] of [...per.entries()].sort()) {
    const tr = Object.entries(r.transports).sort().map(([k, v]) => `${k} sent ${v.sent}${v.partial ? `, partial ${v.partial}` : ''}, failed ${v.failed}`).join('; ');
    lines.push(`${alias}: ${tr}`, `  recipient domains: ${fmt(top(r.domains, 10))}`);
    ctx[alias] = { transports: r.transports, recipientDomains: Object.fromEntries(top(r.domains, 10)) };
  }
  return { message: lines.join('\n'), context: { kind: 'sent-report', from: new Date(from).toISOString(), to: new Date(nowMs).toISOString(), aliases: ctx } };
}

export interface TimersDeps {
  config: GatewayConfig;
  mode: TimersMode;
  /** What /health judges by: the alarms are raised from the same conditions */
  health: () => HealthInput;
  now?: () => Date;
  log?: (line: string) => void;
  /** Sends one notice; throws when AI Maestro does not take it */
  send?: (n: Notice) => Promise<void>;
}

export class Timers {
  private store: TimersStore;
  private now: () => Date;
  private log: (line: string) => void;
  private running = false;

  constructor(private d: TimersDeps) {
    this.now = d.now ?? (() => new Date());
    this.log = d.log ?? ((l) => console.log(l));
    const dir = d.mode === 'shadow' ? path.join(d.config.stateDir, 'shadow') : d.config.stateDir;
    this.store = new TimersStore(path.join(dir, 'timers.json'), this.log);
  }

  get state(): TimersState {
    return this.store.state;
  }

  private get cfg() {
    return this.d.config.routing.timers;
  }

  private tz(): string {
    return this.d.config.routing.imap?.timezone ?? 'UTC';
  }

  private address(agent: string): string {
    return buildAddress(agent, this.d.config.amp.tenant);
  }

  private bump(name: string, now: Date): void {
    const hour = now.toISOString().slice(0, 13);
    const c = (this.state.counters[hour] ??= {});
    c[name] = (c[name] ?? 0) + 1;
    const hours = Object.keys(this.state.counters).sort();
    for (const h of hours.slice(0, Math.max(0, hours.length - COUNTER_BUCKETS))) delete this.state.counters[h];
  }

  /** One message to each agent; shadow logs it instead. Agents are bare names from routing.yaml. */
  private enqueue(kind: string, agents: string[], n: Omit<Notice, 'to'>): void {
    const prefix = this.d.mode === 'shadow' ? '[SHADOW] [TIMERS]' : '[TIMERS]';
    if (agents.length === 0) {
      this.log(`${prefix} ${n.subject}: no agent configured to receive it (logged only)`);
      return;
    }
    for (const agent of agents) {
      if (this.d.mode !== 'live') {
        this.log(`${prefix} would send "${n.subject}" to ${agent}`);
        continue;
      }
      this.state.outbox.push({ ...n, to: this.address(agent), kind, createdAt: this.now().getTime() });
    }
    if (this.state.outbox.length > OUTBOX_MAX) {
      const drop = this.state.outbox.splice(0, this.state.outbox.length - OUTBOX_MAX);
      this.log(`[TIMERS] Outbox full: ${drop.length} oldest message(s) dropped (${[...new Set(drop.map((x) => x.kind))].join(', ')})`);
    }
  }

  /** An urgent delivery AI Maestro took: a pending ack until the agent's reply is sent (spec 3.6). Live only. */
  recordDelivery(email: InboundEmail, target: RouteResult, result: unknown): void {
    // Never throws: the mail is already with AI Maestro, and a throw here would make the caller deliver it again
    try {
      this.record(email, target, result);
    } catch (err) {
      this.log(`[WATCHDOG] could not record an urgent delivery (${errLine(err)})`);
    }
  }

  private record(email: InboundEmail, target: RouteResult, result: unknown): void {
    const wd = this.cfg?.watchdog;
    // A copy is for information: only the alias's own agent is expected to answer
    if (!wd || this.d.mode !== 'live' || !target.urgent || target.copy) return;
    const deliveryId = (isObj(result) && typeof result.deliveryId === 'string' && result.deliveryId) || randomUUID();
    this.state.pendingAcks.push({
      deliveryId, messageId: messageIds(email.messageId)[0] ?? null, alias: email.alias || 'default', agent: target.agentName,
      agentAddress: target.agentAddress, senderDomain: shownDomain(domainOf(email.from)), deliveredAt: this.now().getTime(), escalatedAt: null,
    });
    this.store.save();
  }

  /**
   * A mail was accepted by SMTP or Mandrill for `agent` (full AMP address). It acknowledges the pending urgent mail
   * whose Message-ID is in its In-Reply-To, when the sender is that mail's agent or an escalation agent.
   */
  onSent(agent: string, inReplyTo: string | undefined): void {
    try {
      this.ack(agent, inReplyTo);
    } catch (err) {
      this.log(`[WATCHDOG] could not record a reply (${errLine(err)})`);
    }
  }

  private ack(agent: string, inReplyTo: string | undefined): void {
    const wd = this.cfg?.watchdog;
    if (!wd) return;
    const ids = new Set(messageIds(inReplyTo));
    if (!ids.size) return;
    const who = agent.toLowerCase();
    const escalation = wd.escalateTo.some((a) => this.address(a).toLowerCase() === who);
    const before = this.state.pendingAcks.length;
    this.state.pendingAcks = this.state.pendingAcks.filter((p) => {
      const hit = p.messageId !== null && ids.has(p.messageId) && (p.agentAddress.toLowerCase() === who || escalation);
      if (hit) this.log(`[WATCHDOG] urgent mail for ${p.alias} acknowledged by a reply from ${agent} (delivery ${p.deliveryId})`);
      return !hit;
    });
    if (this.state.pendingAcks.length !== before) this.store.save();
  }

  noteHeartbeat(last: { at: string; status: number | null } | null): void {
    if (!last || (this.state.heartbeat?.at === last.at && this.state.heartbeat?.status === last.status)) return;
    this.state.heartbeat = { at: last.at, status: last.status };
  }

  /** One pass: ledger prune, alarms, watchdog, digest, report, then the outbox. Never throws. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = this.now();
      this.pruneLedgerDaily(now);
      if (this.d.mode !== 'off') {
        const input = this.d.health();
        this.alarms(now, input);
        this.watchdog(now);
        this.digest(now, input);
        this.report(now);
      }
      if (this.d.mode === 'off') return;
      this.store.fresh = false;
      this.store.save();
      await this.flush(now);
    } catch (err) {
      this.log(`[TIMERS] tick failed: ${errLine(err)}`);
    } finally {
      this.running = false;
    }
  }

  private pruneLedgerDaily(now: Date): void {
    const today = localDate(now, this.tz());
    if (this.state.lastPruneDate === today) return;
    this.state.lastPruneDate = today;
    const r = pruneLedger(this.d.config.stateDir, now.getTime());
    if (r.dropped) this.log(`[TIMERS] Sent ledger pruned: ${r.dropped} line(s) older than 35 days dropped, ${r.kept} kept`);
  }

  /** Open conditions, held lists that are full, new dead letters and UIDVALIDITY changes (spec 3.13). */
  private alarms(now: Date, input: HealthInput): void {
    const st = this.state;
    const conds: Condition[] = conditions(input);
    for (const m of input.imap?.mailboxes ?? []) {
      const perAgent = new Map<string, number>();
      for (const h of m.st?.held ?? []) add(perAgent, h.target.agentName);
      for (const [agent, n] of perAgent) {
        if (n >= HELD_MAX_PER_AGENT) conds.push({ key: `held-full:${m.cfg.name}:${agent}`, kind: 'held-full', mailbox: m.cfg.name, detail: `the held list of ${agent} is full (${n}): new mail for it is not recorded (it stays in the mailbox)` });
      }
    }
    const open = new Map(conds.map((c) => [c.key, c]));
    for (const [key, c] of open) {
      if (st.alarms[key]) continue;
      st.alarms[key] = { kind: c.kind, mailbox: c.mailbox, detail: c.detail, openedAt: now.getTime() };
      this.alarm('open', c.kind, c.mailbox, c.detail, now);
    }
    for (const [key, a] of Object.entries(st.alarms)) {
      if (open.has(key)) continue;
      delete st.alarms[key];
      this.alarm('recovered', a.kind, a.mailbox, `open since ${new Date(a.openedAt).toISOString()}: ${a.detail}`, now);
    }

    for (const m of input.imap?.mailboxes ?? []) {
      if (!m.st) continue;
      const name = m.cfg.name;
      // A mailbox whose state shows up for the first time (IMAP was off, a state error, a new mailbox): its existing
      // dead letters are the baseline, not new events
      const baseline = this.store.fresh || !(name in st.deadLettersSeen);
      const seenRaw = st.deadLettersSeen[name];
      const seen = new Set(Array.isArray(seenRaw) ? seenRaw.filter((x) => typeof x === 'string') : []);
      const keys: string[] = [];
      // At most one dead-letter alarm per mailbox per hour: a run of failing mail is one message with a count, never
      // one per mail (an outage dead-letters many at once)
      const dlas = (st.deadLetterAlarm = isObj(st.deadLetterAlarm) ? st.deadLetterAlarm : {});
      // A wrong-shaped entry (the file is ours, but a bad one must never stop the timers) starts over
      const prev = dlas[name] as any;
      const dla = dlas[name] = isObj(prev) && Number.isFinite(prev.lastAt) && Array.isArray(prev.waiting) && Number.isFinite(prev.more)
        ? { lastAt: prev.lastAt, waiting: prev.waiting.filter((x: unknown) => typeof x === 'string').slice(0, DEAD_LETTER_ALARM_LINES), more: prev.more }
        : { lastAt: 0, waiting: [], more: 0 };
      for (const dl of m.st.deadLetters) {
        const k = `${dl.folder}|${dl.uid}|${dl.at}`;
        keys.push(k);
        if (seen.has(k) || baseline) continue;
        const line = `folder ${dl.folder}, group ${dl.group ?? '-'}, UID ${dl.uid}, Message-ID hash ${dl.messageIdHash}: ${dl.reason}`;
        this.log(`[DEAD-LETTER] ${name}: ${line}`);
        if (dla.waiting.length < DEAD_LETTER_ALARM_LINES) dla.waiting.push(line); else dla.more++;
      }
      st.deadLettersSeen[name] = keys;
      // A clock set back past the last alarm does not hold alarms until it catches up
      if (dla.waiting.length > 0 && (now.getTime() < dla.lastAt || now.getTime() - dla.lastAt >= DEAD_LETTER_ALARM_EVERY_MS)) {
        const total = dla.waiting.length + dla.more;
        this.alarm('event', 'dead-letter', name, total === 1 ? dla.waiting[0]
          : `${total} dead letters: ${dla.waiting.join('; ')}${dla.more ? `; and ${dla.more} more (in the log and the digest)` : ''}`, now);
        dlas[name] = { lastAt: now.getTime(), waiting: [], more: 0 };
      }
      for (const [ck, c] of Object.entries(m.st.cursors)) {
        if (c.uidValidity === null) continue;
        const k = `${name}|${m.st.host ?? ''}|${ck}|${c.folder ?? ''}`;
        const prev = st.uidValidity[k];
        if (prev !== undefined && prev !== c.uidValidity && !this.store.fresh) {
          this.alarm('event', 'uidvalidity-changed', name, `${ck}: UIDVALIDITY ${prev} -> ${c.uidValidity}; the folder was rebuilt, the cursor moved to the newest UID, nothing replayed`, now);
        }
        st.uidValidity[k] = c.uidValidity;
      }
    }
  }

  private alarm(state: 'open' | 'recovered' | 'event', kind: string, mailbox: string | undefined, detail: string, now: Date): void {
    const what = kind.replace(/-/g, ' ');
    const tag = state === 'recovered' ? 'RECOVERED' : 'ALARM';
    const subject = `[${tag}] ${what}${mailbox ? `: ${mailbox}` : ''}`;
    this.log(`[${tag}] ${what}${mailbox ? ` ${mailbox}` : ''}: ${detail}`);
    if (state !== 'recovered') this.bump(`alarm:${kind}`, now);
    this.enqueue('alarm', this.cfg?.watchdog?.escalateTo ?? [], {
      subject,
      message: [`${state === 'recovered' ? 'Recovered' : 'Alarm'}: ${what}`, ...(mailbox ? [`Mailbox: ${mailbox}`] : []), `Detail: ${detail}`, `At: ${now.toISOString()}`].join('\n'),
      priority: 'high',
      context: { kind: 'alarm', alarm: kind, state, ...(mailbox ? { mailbox } : {}), detail, at: now.toISOString() },
    });
  }

  private watchdog(now: Date): void {
    const wd = this.cfg?.watchdog;
    const st = this.state;
    st.pendingAcks = st.pendingAcks.filter((p) => {
      if (now.getTime() - p.deliveredAt <= ACK_MAX_AGE_MS) return true;
      this.bump('acks-dropped', now);
      this.log(`[WATCHDOG] urgent mail for ${p.alias} (delivery ${p.deliveryId}) still unanswered after 7 days: dropped`);
      return false;
    });
    if (!wd) return;
    for (const p of st.pendingAcks) {
      if (p.escalatedAt !== null || now.getTime() - p.deliveredAt < wd.ackWithinMs) continue;
      p.escalatedAt = now.getTime();
      this.bump('escalated', now);
      const arrived = new Date(p.deliveredAt).toISOString();
      this.log(`[WATCHDOG] urgent mail for ${p.alias} to ${p.agent} unanswered for ${Math.round(wd.ackWithinMs / 60_000)} min: escalated to ${wd.escalateTo.join(', ')}`);
      this.enqueue('escalation', wd.escalateTo, {
        subject: `[URGENT UNANSWERED] ${p.alias}`,
        message: [
          `Urgent mail to ${p.alias} has had no reply for ${Math.round((now.getTime() - p.deliveredAt) / 60_000)} minutes.`,
          `Agent: ${p.agent}`, `Sender domain: ${p.senderDomain}`, `Arrived: ${arrived}`, `Delivery id: ${p.deliveryId}`,
          'Read it in the mailbox or ask the agent. A reply sent through the gateway with In-Reply-To set to the mail clears this.',
        ].join('\n'),
        priority: 'high',
        context: { kind: 'escalation', alias: p.alias, agent: p.agent, senderDomain: p.senderDomain, arrivedAt: arrived, deliveryId: p.deliveryId },
      });
    }
  }

  private digest(now: Date, input: HealthInput): void {
    const cfg = this.cfg?.digest;
    if (!cfg) return;
    const slot = dailySlot(now, this.tz(), cfg.atMin);
    // First start with a digest configured: no digest for a slot that passed before the gateway knew about it
    if (this.state.lastDigestDate === null) { this.state.lastDigestDate = slot; return; }
    if (this.state.lastDigestDate >= slot) return;
    this.state.lastDigestDate = slot;
    const { message, context } = buildDigest(now.getTime(), input, this.state, readLedger(this.d.config.stateDir, now.getTime() - DAY));
    this.log(`[TIMERS] postmaster digest for ${slot}`);
    this.enqueue('digest', [cfg.to], { subject: `[DIGEST] Postmaster digest ${slot}`, message, priority: 'normal', context });
  }

  private report(now: Date): void {
    const cfg = this.cfg?.sentReport;
    if (!cfg) return;
    const slot = weeklySlot(now, this.tz(), cfg.day, cfg.atMin);
    if (this.state.lastReportDate === null) { this.state.lastReportDate = slot; return; }
    if (this.state.lastReportDate >= slot) return;
    this.state.lastReportDate = slot;
    const { message, context } = buildSentReport(now.getTime(), readLedger(this.d.config.stateDir, now.getTime() - 7 * DAY));
    this.log(`[TIMERS] weekly sent report for the week to ${slot}`);
    this.enqueue('sent-report', [cfg.to], { subject: `[REPORT] Sent report, week to ${slot}`, message, priority: 'normal', context });
  }

  /** Send what waits, oldest first; stop at the first refusal (AI Maestro is down: the next tick tries again). */
  private async flush(now: Date): Promise<void> {
    if (this.d.mode !== 'live') return;
    const st = this.state;
    const stale = st.outbox.filter((n) => now.getTime() - n.createdAt > OUTBOX_MAX_AGE_MS);
    if (stale.length) {
      this.log(`[TIMERS] ${stale.length} message(s) AI Maestro did not take in 24 hours dropped (${[...new Set(stale.map((n) => n.kind))].join(', ')})`);
      st.outbox = st.outbox.filter((n) => !stale.includes(n));
      this.store.save();
    }
    const send = this.d.send ?? ((n: Notice) => sendNotice(this.d.config, n));
    while (st.outbox.length) {
      const n = st.outbox[0];
      try {
        await send({ to: n.to, subject: n.subject, message: n.message, priority: n.priority, context: n.context });
      } catch (err) {
        this.log(`[TIMERS] AI Maestro did not take "${n.subject}" (${errLine(err)}); ${st.outbox.length} message(s) wait for the next try`);
        return;
      }
      st.outbox.shift();
      this.store.save();
    }
  }
}
