/**
 * The per-company mail configuration: one schema for routing.yaml (routes, defaults, imap)
 * and the mailbox section of the credentials file. Nothing company-specific lives in code:
 * a second company is a second file.
 *
 * Errors come in three scopes, so one bad entry never takes down more than it must:
 *   - file:    routes/defaults malformed, or a secret key anywhere in the file -> the file is refused
 *   - imap:    timezone, business hours, schedules or the hold list malformed  -> IMAP does not start
 *   - mailbox: anything inside one mailbox (or its credential)                  -> that mailbox does not start
 */

import { parseOAuth, TokenSource } from './oauth.js';

export interface FromRule {
  /** Exact address ("noreply@example.com") or "@domain" for exactly that domain */
  from: string;
  agents: string[];
}

export interface RouteEntry {
  /** First of `agents`; kept for the management API and UI, which show one agent per route */
  agent: string;
  /** One agent, or several when the alias is copied to more than one */
  agents: string[];
  /** Mail from these senders goes to the rule's agents instead (routing only, never trust) */
  fromRules: FromRule[];
  urgent: boolean;
  /** IMAP: mail from an authenticated sender whose subject starts with a prefix is urgent, at most maxPerHour an hour */
  urgentRules: UrgentRule[];
}

export interface UrgentRule { from: string; subjectPrefix: string; maxPerHour: number }

export interface DefaultEntry { agent: string }

export interface Schedule {
  everyMs: number;
  /** true: poll only inside business hours */
  window: boolean;
}

export interface BusinessHours {
  /** 0 = Sunday ... 6 = Saturday */
  days: number[];
  startMin: number;
  endMin: number;
}

export interface ImapGroup {
  name: string;
  schedule: string;
  aliases: string[];
  isDefault: boolean;
}

export type SpamMode = 'ignore' | 'count' | 'deliver';

export interface MailboxConfig {
  name: string;
  tenant: string;
  host: string;
  port: number;
  credential: string;
  authservId: string;
  folder: string;
  spam: { folder: string; mode: SpamMode; schedule: Schedule };
  groups: ImapGroup[];
  operatorSenders: string[];
  /** Mail from these authenticated senders keeps its whole body (no max_body_chars cut); still wrapped as external */
  fullBodySenders: string[];
  /** Unmatched mail (no alias found) goes here; else the tenant default */
  defaultAgent: string | null;
  /** Extra agents told about a bounce or a complaint on this mailbox, besides the owner */
  alerts: { bounce: string[]; complaint: string[] };
  limits: MailLimits;
  /** SMTP host for send-as through this mailbox (implicit TLS, or STARTTLS with TLS required, G9); null: no send-as through it */
  smtp: { host: string; port: number; security: SmtpSecurity } | null;
  /** Cut-over (spec section 8): aliases live on the gateway from a UID; an `untilUid` means rolled back */
  liveAliases: { alias: string; fromUid: number; untilUid: number | null; folder: string }[];
}

export interface MailLimits {
  /** Full message fetched only up to this size; above it the mail is delivered with headers only */
  maxFetchBytes: number;
  /** A header block larger than this is skipped (logged by UID) */
  maxHeaderBytes: number;
  /** One attachment larger than this is dropped (named in the delivery, not saved) */
  maxAttachmentBytes: number;
  /** Attachments past this count are dropped */
  maxAttachments: number;
  /** Text and HTML bodies are cut to this many characters */
  maxBodyChars: number;
  /** Failed AMP deliveries before a mail is dead-lettered */
  maxSendRetries: number;
  /** Polls whose body read stalls the connection before the mail goes out with its headers only */
  maxBodyTimeouts: number;
  /** SMTP sends through this mailbox in any 24 hours (G14); null: no cap */
  maxSendsPerDay: number | null;
  /** Spoofed-mail records kept in state per mailbox; the oldest are dropped and counted */
  maxSpoofedRecords: number;
}

/** G9: implicit TLS (465) or STARTTLS with TLS required (587); never plain text */
export type SmtpSecurity = 'tls' | 'starttls';
/** 587 is the submission port (STARTTLS); every other port keeps implicit TLS, as before 0.2.21 */
export const defaultSmtpSecurity = (port: number): SmtpSecurity => (port === 587 ? 'starttls' : 'tls');

export interface SendAsEntry {
  mailbox: string;
  agents: string[];
  /** G13: the sender name of every mail from this alias; the agent's fromName cannot replace it */
  fromName: string | null;
  /** G13: added under the body of every mail from this alias */
  signature: string | null;
  /**
   * G5: this address's own send mode, independent of live_aliases. null (not set): today's rule, MAIL_SMTP_MODE
   * decides and the alias must be live in live_aliases. off: refused. shadow: checked, logged and counted, never sent.
   * live: sent (MAIL_SMTP_MODE still stops it when off, and makes it shadow when shadow), live_aliases not needed.
   */
  mode: SendMode | null;
}

export type SendMode = 'off' | 'shadow' | 'live';

export interface ImapConfig {
  timezone: string;
  businessHours: BusinessHours | null;
  schedules: Record<string, Schedule>;
  /** Mailboxes that passed validation */
  mailboxes: MailboxConfig[];
  /** Mailbox name -> why it does not start */
  mailboxErrors: Record<string, string>;
  /** Agents that get nothing; their mail is kept and delivered when they leave the list */
  hold: string[];
  /** Set when the imap section as a whole is invalid: no mailbox starts */
  error: string | null;
  /** `outbound.send_as`: alias (lower case) -> the mailbox it is sent through and the agents that may send as it */
  sendAs: Record<string, SendAsEntry>;
  /** send_as alias -> why it is left out */
  sendAsErrors: Record<string, string>;
}

/** `imap.timers` (spec 3.6, 3.13). Agent names are bare names; the address is built as for every agent. */
export interface TimersConfig {
  /** Urgent watchdog; its `escalate_to` agents also get the alarms (3.13) */
  watchdog: { ackWithinMs: number; escalateTo: string[]; pollStaleAfter: number; cursorStuckAfter: number } | null;
  /** Daily postmaster digest at a local time (minutes after midnight in imap.timezone) */
  digest: { atMin: number; to: string } | null;
  /** Weekly sent report: day (0 = Sunday) and local time */
  sentReport: { day: number; atMin: number; to: string } | null;
}

/** `imap.heartbeat` (spec 3.13): used only when PLATFORM_URL is set; healthyWithinMs is also the health window */
export interface HeartbeatConfig { everyMs: number; healthyWithinMs: number }

export const HEARTBEAT_DEFAULTS: HeartbeatConfig = { everyMs: 5 * 60_000, healthyWithinMs: 15 * 60_000 };
export const WATCHDOG_DEFAULTS = { ackWithinMs: 15 * 60_000, pollStaleAfter: 3, cursorStuckAfter: 3 };

/** The platform heartbeat (spec 3.9, 3.13): PLATFORM_URL, COMPANY_ID and the gateway token from the credentials file */
export interface PlatformConfig { url: string; companyId: string; token: string }

export interface RoutingConfig {
  routes: Record<string, RouteEntry>;
  defaults: Record<string, DefaultEntry>;
  imap: ImapConfig | null;
  /** `imap.timers`; unset: no watchdog, digest or report, and alarms are logged only */
  timers?: TimersConfig;
  /** `imap.heartbeat`; unset: HEARTBEAT_DEFAULTS */
  heartbeat?: HeartbeatConfig;
  /**
   * `imap.outbound.allowed_recipients`: when set, every To, Cc and Bcc of an outbound mail must match one entry
   * (address or @domain), on both transports. Unset: no restriction.
   */
  allowedRecipients?: string[];
}

/** An app password, or (G1) an OAuth sign-in: then `password` is empty and `token` renews the access token */
export interface MailboxCredential { username: string; password: string; token?: TokenSource }

export const DEFAULT_LIMITS: MailLimits = {
  maxFetchBytes: 25 * 1024 * 1024,
  maxHeaderBytes: 256 * 1024,
  maxAttachmentBytes: 25 * 1024 * 1024,
  maxAttachments: 50,
  maxBodyChars: 1_000_000,
  maxSendRetries: 5,
  maxBodyTimeouts: 3,
  maxSpoofedRecords: 5000,
  maxSendsPerDay: null,
};

/** password, app_password, passwd, pass, secret, client_secret, token, access_token, api_key, apikey, private_key ... */
const SECRET_KEY = /(^|_)(password|passwd|pass|secret|token|apikey|api_key|private_key)$/i;
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const ADDRESS = /^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$/;
/** Agent and mailbox names: what an AMP agent name and a state key may hold */
const NAME = /^[a-zA-Z0-9_-]+$/;

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

export class ConfigError extends Error {}

/** Refuse keys the schema does not know: a typo (from_rule, urgnet) must not silently do nothing. */
function knownKeys(obj: Record<string, unknown>, allowed: string[], where: string): void {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (extra.length > 0) throw new ConfigError(`${where}: unknown key ${extra.map((k) => `"${k}"`).join(', ')} (allowed: ${allowed.join(', ')})`);
}

/** Every key path in the value whose last segment is a secret's name. */
export function secretKeyPaths(value: unknown, at = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => secretKeyPaths(v, `${at}[${i}]`));
  if (!isObj(value)) return [];
  return Object.entries(value).flatMap(([k, v]) => [
    ...(SECRET_KEY.test(k) ? [`${at}${at ? '.' : ''}${k}`] : []),
    ...secretKeyPaths(v, `${at}${at ? '.' : ''}${k}`),
  ]);
}

/** "5m", "1h" -> milliseconds; null when not a duration of at least one minute. */
export function parseDuration(raw: unknown): number | null {
  const m = /^(\d+)\s*([mh])$/.exec(String(raw ?? '').trim());
  if (!m) return null;
  const ms = Number(m[1]) * (m[2] === 'h' ? 3_600_000 : 60_000);
  return ms >= 60_000 ? ms : null;
}

function parseHhmm(raw: unknown): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(String(raw ?? ''));
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h <= 24 && min < 60 && h * 60 + min <= 1440 ? h * 60 + min : null;
}

function agentList(raw: unknown, where: string): string[] {
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  for (const a of list) {
    if (typeof a !== 'string' || !NAME.test(a.trim())) throw new ConfigError(`${where}: agent names may hold letters, digits, "_" and "-" only (got ${JSON.stringify(a)})`);
  }
  return list.map((a: string) => a.trim());
}

function senderPattern(raw: unknown, where: string): string {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!(ADDRESS.test(s) || /^@[^@\s]+\.[^@\s]+$/.test(s))) {
    throw new ConfigError(`${where}: "from" must be an address or @domain`);
  }
  return s;
}

function parseRoutes(raw: unknown): Record<string, RouteEntry> {
  if (raw === undefined || raw === null) return {};
  if (!isObj(raw)) throw new ConfigError('routes must be a map of address -> { agent }');
  const out: Record<string, RouteEntry> = {};
  for (const [addr, t] of Object.entries(raw)) {
    const key = addr.trim().toLowerCase();
    const where = `routes."${addr}"`;
    if (!ADDRESS.test(key)) throw new ConfigError(`${where}: not an email address`);
    if (!isObj(t)) throw new ConfigError(`${where}: must be { agent } or { agents }`);
    // host: written by the management UI, unused
    knownKeys(t, ['agent', 'agents', 'from_rules', 'urgent', 'urgent_rules', 'host'], where);
    if (t.agent !== undefined && t.agents !== undefined) throw new ConfigError(`${where}: give agent or agents, not both`);
    const agents = agentList(t.agent ?? t.agents, where);
    if (agents.length === 0) throw new ConfigError(`${where}: no agent`);
    if (t.from_rules !== undefined && !Array.isArray(t.from_rules)) throw new ConfigError(`${where}.from_rules must be a list`);
    const fromRules = ((t.from_rules ?? []) as unknown[]).map((r, i) => {
      const w = `${where}.from_rules[${i}]`;
      if (!isObj(r)) throw new ConfigError(`${w}: must be { from, agent }`);
      knownKeys(r, ['from', 'agent', 'agents'], w);
      if (r.agent !== undefined && r.agents !== undefined) throw new ConfigError(`${w}: give agent or agents, not both`);
      const ruleAgents = agentList(r.agent ?? r.agents, w);
      if (ruleAgents.length === 0) throw new ConfigError(`${w}: no agent`);
      return { from: senderPattern(r.from, w), agents: ruleAgents };
    });
    if (t.urgent !== undefined && typeof t.urgent !== 'boolean') throw new ConfigError(`${where}.urgent must be true or false`);
    if (t.urgent_rules !== undefined && !Array.isArray(t.urgent_rules)) throw new ConfigError(`${where}.urgent_rules must be a list`);
    const urgentRules = ((t.urgent_rules ?? []) as unknown[]).map((r, i) => {
      const w = `${where}.urgent_rules[${i}]`;
      if (!isObj(r)) throw new ConfigError(`${w}: must be { from, subject_prefix, max_per_hour }`);
      knownKeys(r, ['from', 'subject_prefix', 'max_per_hour'], w);
      if (typeof r.subject_prefix !== 'string' || !r.subject_prefix.trim()) throw new ConfigError(`${w}.subject_prefix is required`);
      // The cap is required: an alert storm must not flood the agent with urgent mail
      if (!Number.isInteger(r.max_per_hour) || (r.max_per_hour as number) < 1) throw new ConfigError(`${w}.max_per_hour must be a whole number of at least 1`);
      return { from: senderPattern(r.from, w), subjectPrefix: r.subject_prefix.trim().toLowerCase(), maxPerHour: r.max_per_hour as number };
    });
    if (out[key]) throw new ConfigError(`${where}: the address is listed twice`);
    out[key] = { agent: agents[0], agents: [...new Set(agents)], fromRules, urgent: t.urgent === true, urgentRules };
  }
  return out;
}

function parseDefaults(raw: unknown): Record<string, DefaultEntry> {
  if (raw === undefined || raw === null) return {};
  if (!isObj(raw)) throw new ConfigError('defaults must be a map of tenant -> { agent }');
  const out: Record<string, DefaultEntry> = {};
  for (const [tenant, t] of Object.entries(raw)) {
    if (!isObj(t)) throw new ConfigError(`defaults.${tenant}: must be { agent }`);
    knownKeys(t, ['agent', 'host'], `defaults.${tenant}`);
    const [agent] = agentList(t.agent, `defaults.${tenant}`);
    if (!agent) throw new ConfigError(`defaults.${tenant}: must be { agent }`);
    out[tenant] = { agent };
  }
  return out;
}

function parseSchedule(raw: unknown, where: string): Schedule {
  if (!isObj(raw)) throw new ConfigError(`${where}: must be { every, window? }`);
  knownKeys(raw, ['every', 'window'], where);
  const everyMs = parseDuration(raw.every);
  if (everyMs === null) throw new ConfigError(`${where}.every must be a duration of at least 1m ("5m", "1h")`);
  if (raw.window !== undefined && raw.window !== 'business_hours') throw new ConfigError(`${where}.window must be business_hours`);
  return { everyMs, window: raw.window === 'business_hours' };
}

function parseBusinessHours(raw: unknown): BusinessHours | null {
  if (raw === undefined || raw === null) return null;
  if (!isObj(raw) || !Array.isArray(raw.days)) throw new ConfigError('imap.business_hours must be { days, start, end }');
  knownKeys(raw, ['days', 'start', 'end'], 'imap.business_hours');
  const days = raw.days.map((d: unknown) => DAYS.indexOf(String(d).toLowerCase()));
  if (days.length === 0 || days.some((d: number) => d < 0)) throw new ConfigError('imap.business_hours.days must be day names (mon, tue, ...)');
  const startMin = parseHhmm(raw.start);
  const endMin = parseHhmm(raw.end);
  if (startMin === null || endMin === null || endMin <= startMin) {
    throw new ConfigError('imap.business_hours start and end must be "HH:MM", start before end');
  }
  return { days: [...new Set<number>(days)], startMin, endMin };
}

function positiveInt(raw: unknown, fallback: number, where: string): number {
  if (raw === undefined) return fallback;
  if (!Number.isInteger(raw) || (raw as number) <= 0) throw new ConfigError(`${where} must be a positive whole number`);
  return raw as number;
}

function parseMailbox(
  name: string,
  raw: unknown,
  ctx: { schedules: Record<string, Schedule>; businessHours: BusinessHours | null; routes: Record<string, RouteEntry>; defaults: Record<string, DefaultEntry> },
): MailboxConfig {
  const where = `imap.mailboxes.${name}`;
  if (!NAME.test(name)) throw new ConfigError(`${where}: the name may hold letters, digits, "_" and "-" only`);
  if (!isObj(raw)) throw new ConfigError(`${where}: must be a map`);
  knownKeys(raw, ['tenant', 'host', 'port', 'credential', 'authserv_id', 'folder', 'spam', 'groups', 'default_agent', 'operator_senders', 'full_body_senders', 'alerts',
    'smtp', 'live_aliases', 'max_fetch_bytes', 'max_header_bytes', 'max_attachment_bytes', 'max_attachments', 'max_body_chars', 'max_send_retries',
    'max_body_timeouts', 'max_spoofed_records', 'max_sends_per_day'], where);
  const str = (k: string, required = true): string => {
    const v = raw[k];
    if (v === undefined && !required) return '';
    if (typeof v !== 'string' || !v.trim()) throw new ConfigError(`${where}.${k} is required`);
    return v.trim();
  };
  const tenant = str('tenant');
  const host = str('host');
  const credential = str('credential');
  // Optional (G8): without it every sender is outside and sender rules, urgent rules and trusted senders are off
  const authservId = raw.authserv_id === null || (typeof raw.authserv_id === 'string' && !raw.authserv_id.trim()) ? '' : str('authserv_id', false).toLowerCase();
  const port = raw.port === undefined ? 993 : positiveInt(raw.port, 993, `${where}.port`);
  const folder = raw.folder === undefined ? 'INBOX' : str('folder');

  const spamRaw = raw.spam ?? {};
  if (!isObj(spamRaw)) throw new ConfigError(`${where}.spam must be a map`);
  knownKeys(spamRaw, ['folder', 'mode', 'every'], `${where}.spam`);
  const mode = (spamRaw.mode ?? 'count') as SpamMode;
  if (!['ignore', 'count', 'deliver'].includes(mode)) throw new ConfigError(`${where}.spam.mode must be ignore, count or deliver`);
  const spamEvery = parseDuration(spamRaw.every ?? '30m');
  if (spamEvery === null) throw new ConfigError(`${where}.spam.every must be a duration of at least 1m`);
  const spamFolder = spamRaw.folder === undefined ? 'auto' : String(spamRaw.folder).trim();
  if (!spamFolder) throw new ConfigError(`${where}.spam.folder must be a folder name or auto`);

  if (!isObj(raw.groups) || Object.keys(raw.groups).length === 0) throw new ConfigError(`${where}.groups: at least one group is required`);
  const seen = new Map<string, string>();
  const groups: ImapGroup[] = Object.entries(raw.groups).map(([gname, g]) => {
    const gw = `${where}.groups.${gname}`;
    if (!isObj(g)) throw new ConfigError(`${gw}: must be { schedule, aliases }`);
    knownKeys(g, ['schedule', 'aliases', 'default'], gw);
    if (typeof g.schedule !== 'string' || !ctx.schedules[g.schedule]) throw new ConfigError(`${gw}.schedule: unknown schedule "${g.schedule}"`);
    if (ctx.schedules[g.schedule].window && !ctx.businessHours) throw new ConfigError(`${gw}.schedule uses business_hours, but imap.business_hours is not set`);
    if (g.aliases !== undefined && !Array.isArray(g.aliases)) throw new ConfigError(`${gw}.aliases must be a list`);
    if (g.default !== undefined && typeof g.default !== 'boolean') throw new ConfigError(`${gw}.default must be true or false`);
    const aliases = ((g.aliases ?? []) as unknown[]).map((a) => {
      const addr = String(a ?? '').trim().toLowerCase();
      if (!ADDRESS.test(addr)) throw new ConfigError(`${gw}.aliases: "${String(a)}" is not an email address`);
      const other = seen.get(addr);
      if (other !== undefined) throw new ConfigError(`${where}: alias ${addr} is in two groups (${other}, ${gname})`);
      seen.set(addr, gname);
      if (!ctx.routes[addr] && !ctx.defaults[tenant]) {
        throw new ConfigError(`${gw}: alias ${addr} has no route and tenant ${tenant} has no default`);
      }
      return addr;
    });
    return { name: gname, schedule: g.schedule, aliases, isDefault: g.default === true };
  });
  const defaults = groups.filter((g) => g.isDefault);
  if (defaults.length !== 1) throw new ConfigError(`${where}: exactly one group must be default: true (found ${defaults.length})`);

  const defaultAgent = raw.default_agent === undefined ? null : agentList(raw.default_agent, `${where}.default_agent`)[0];
  if (!defaultAgent && !ctx.defaults[tenant]) {
    throw new ConfigError(`${where}: unmatched mail has nowhere to go (set default_agent or defaults.${tenant})`);
  }

  if (raw.operator_senders !== undefined && !Array.isArray(raw.operator_senders)) throw new ConfigError(`${where}.operator_senders must be a list`);
  const operatorSenders = ((raw.operator_senders ?? []) as unknown[]).map((s, i) => senderPattern(s, `${where}.operator_senders[${i}]`));
  if (raw.full_body_senders !== undefined && !Array.isArray(raw.full_body_senders)) throw new ConfigError(`${where}.full_body_senders must be a list`);
  const fullBodySenders = ((raw.full_body_senders ?? []) as unknown[]).map((s, i) => senderPattern(s, `${where}.full_body_senders[${i}]`));

  const alertsRaw = raw.alerts ?? {};
  if (!isObj(alertsRaw)) throw new ConfigError(`${where}.alerts must be { bounce, complaint }`);
  for (const k of Object.keys(alertsRaw)) {
    if (k !== 'bounce' && k !== 'complaint') throw new ConfigError(`${where}.alerts.${k}: only bounce and complaint`);
  }
  const alerts = {
    bounce: agentList(alertsRaw.bounce, `${where}.alerts.bounce`),
    complaint: agentList(alertsRaw.complaint, `${where}.alerts.complaint`),
  };

  const limits: MailLimits = {
    maxFetchBytes: positiveInt(raw.max_fetch_bytes, DEFAULT_LIMITS.maxFetchBytes, `${where}.max_fetch_bytes`),
    maxHeaderBytes: positiveInt(raw.max_header_bytes, DEFAULT_LIMITS.maxHeaderBytes, `${where}.max_header_bytes`),
    maxAttachmentBytes: positiveInt(raw.max_attachment_bytes, DEFAULT_LIMITS.maxAttachmentBytes, `${where}.max_attachment_bytes`),
    maxAttachments: positiveInt(raw.max_attachments, DEFAULT_LIMITS.maxAttachments, `${where}.max_attachments`),
    maxBodyChars: positiveInt(raw.max_body_chars, DEFAULT_LIMITS.maxBodyChars, `${where}.max_body_chars`),
    maxSendRetries: positiveInt(raw.max_send_retries, DEFAULT_LIMITS.maxSendRetries, `${where}.max_send_retries`),
    maxBodyTimeouts: positiveInt(raw.max_body_timeouts, DEFAULT_LIMITS.maxBodyTimeouts, `${where}.max_body_timeouts`),
    maxSpoofedRecords: positiveInt(raw.max_spoofed_records, DEFAULT_LIMITS.maxSpoofedRecords, `${where}.max_spoofed_records`),
    maxSendsPerDay: raw.max_sends_per_day === undefined ? null : positiveInt(raw.max_sends_per_day, 0, `${where}.max_sends_per_day`),
  };

  let smtp: MailboxConfig['smtp'] = null;
  if (raw.smtp !== undefined) {
    if (!isObj(raw.smtp)) throw new ConfigError(`${where}.smtp must be { host, port, security? }`);
    knownKeys(raw.smtp, ['host', 'port', 'security'], `${where}.smtp`);
    if (typeof raw.smtp.host !== 'string' || !raw.smtp.host.trim()) throw new ConfigError(`${where}.smtp.host is required`);
    const smtpPort = positiveInt(raw.smtp.port, 465, `${where}.smtp.port`);
    if (raw.smtp.security !== undefined && raw.smtp.security !== 'tls' && raw.smtp.security !== 'starttls') {
      throw new ConfigError(`${where}.smtp.security must be tls or starttls (there is no plain-text mode)`);
    }
    smtp = { host: raw.smtp.host.trim(), port: smtpPort, security: raw.smtp.security ?? defaultSmtpSecurity(smtpPort) };
  }

  if (raw.live_aliases !== undefined && !Array.isArray(raw.live_aliases)) throw new ConfigError(`${where}.live_aliases must be a list`);
  const liveAliases = ((raw.live_aliases ?? []) as unknown[]).map((l, i) => {
    const lw = `${where}.live_aliases[${i}]`;
    if (!isObj(l)) throw new ConfigError(`${lw}: must be { alias, from_uid, until_uid? }`);
    knownKeys(l, ['alias', 'from_uid', 'until_uid', 'folder'], lw);
    const alias = String(l.alias ?? '').trim().toLowerCase();
    if (alias !== 'default' && !ADDRESS.test(alias)) throw new ConfigError(`${lw}.alias: "${String(l.alias)}" is not an email address or default`);
    if (alias !== 'default' && !seen.has(alias)) throw new ConfigError(`${lw}.alias: ${alias} is in no group of this mailbox`);
    if (!Number.isInteger(l.from_uid) || l.from_uid < 0) throw new ConfigError(`${lw}.from_uid must be a whole number`);
    if (l.until_uid !== undefined && (!Number.isInteger(l.until_uid) || l.until_uid < l.from_uid)) {
      throw new ConfigError(`${lw}.until_uid must be a whole number not below from_uid`);
    }
    // folder: defaults to the mailbox's folder; UIDs are per folder (a spam folder in mode deliver needs its own entries)
    if (l.folder !== undefined && (typeof l.folder !== 'string' || !l.folder.trim())) throw new ConfigError(`${lw}.folder must be a folder name`);
    const lf = l.folder === undefined ? folder : (l.folder as string).trim();
    if (lf !== folder && spamFolder !== 'auto' && lf !== spamFolder) throw new ConfigError(`${lw}.folder: ${lf} is not a folder this mailbox reads`);
    return { alias, fromUid: l.from_uid as number, untilUid: (l.until_uid as number | undefined) ?? null, folder: lf };
  });

  return {
    name, tenant, host, port, credential, authservId, folder,
    spam: { folder: spamFolder, mode, schedule: { everyMs: spamEvery, window: false } },
    groups, operatorSenders, fullBodySenders, defaultAgent, alerts, limits, smtp, liveAliases,
  };
}

function parseImap(raw: unknown, routes: Record<string, RouteEntry>, defaults: Record<string, DefaultEntry>): ImapConfig {
  const out: ImapConfig = { timezone: 'UTC', businessHours: null, schedules: {}, mailboxes: [], mailboxErrors: {}, hold: [], error: null, sendAs: {}, sendAsErrors: {} };
  try {
    if (!isObj(raw)) throw new ConfigError('imap must be a map');
    // outbound and timers belong to the SMTP and timer parts (spec 3.6, 3.7), validated there
    knownKeys(raw, ['timezone', 'business_hours', 'schedules', 'hold', 'mailboxes', 'outbound', 'timers', 'heartbeat'], 'imap');
    out.timezone = raw.timezone === undefined ? 'UTC' : String(raw.timezone);
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: out.timezone });
    } catch {
      throw new ConfigError(`imap.timezone: "${out.timezone}" is not an IANA time zone`);
    }
    out.businessHours = parseBusinessHours(raw.business_hours);
    if (raw.schedules !== undefined && !isObj(raw.schedules)) throw new ConfigError('imap.schedules must be a map');
    for (const [n, s] of Object.entries(raw.schedules ?? {})) out.schedules[n] = parseSchedule(s, `imap.schedules.${n}`);
    out.hold = agentList(raw.hold, 'imap.hold');
    if (raw.mailboxes !== undefined && !isObj(raw.mailboxes)) throw new ConfigError('imap.mailboxes must be a map');
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    out.error = err.message;
    return out;
  }
  for (const [name, mb] of Object.entries(raw.mailboxes ?? {})) {
    try {
      out.mailboxes.push(parseMailbox(name, mb, { schedules: out.schedules, businessHours: out.businessHours, routes, defaults }));
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      out.mailboxErrors[name] = err.message;
    }
  }
  parseSendAs(raw.outbound, out);
  return out;
}

/** A header value never holds a line break; a signature (body text) may hold LF, never another control character */
function optionalText(raw: unknown, where: string, max: number, lines: boolean): string | null {
  if (raw === undefined) return null;
  if (typeof raw !== 'string') throw new ConfigError(`${where} must be text`);
  const v = raw.replace(/\r\n/g, '\n').trim();
  if (!v || v.length > max) throw new ConfigError(`${where} must be 1 to ${max} characters`);
  if ((lines ? /[\x00-\x09\x0b-\x1f\x7f]/ : /[\x00-\x1f\x7f]/).test(v)) throw new ConfigError(`${where} holds a ${lines ? 'control character' : 'line break or control character'}`);
  return v;
}

/**
 * `imap.outbound.send_as` (spec 3.7, 3.9). A bad entry is left out (that alias cannot send by SMTP); the others
 * stand. An `outbound` that is not a map refuses the imap section.
 */
function parseSendAs(raw: unknown, out: ImapConfig): void {
  if (raw === undefined) return;
  if (!isObj(raw)) { out.error = 'imap.outbound must be a map'; return; }
  try {
    knownKeys(raw, ['send_as', 'allowed_recipients'], 'imap.outbound');
  } catch (err) {
    out.error = (err as Error).message;
    return;
  }
  if (raw.send_as !== undefined && !isObj(raw.send_as)) { out.error = 'imap.outbound.send_as must be a map'; return; }
  for (const [key, e] of Object.entries(raw.send_as ?? {})) {
    const alias = key.trim().toLowerCase();
    const where = `imap.outbound.send_as."${key}"`;
    try {
      if (!ADDRESS.test(alias)) throw new ConfigError(`${where}: not an email address`);
      if (!isObj(e)) throw new ConfigError(`${where}: must be { mailbox, agents }`);
      knownKeys(e, ['mailbox', 'agents', 'from_name', 'signature', 'mode'], where);
      if (e.mode !== undefined && e.mode !== 'off' && e.mode !== 'shadow' && e.mode !== 'live') throw new ConfigError(`${where}.mode must be off, shadow or live`);
      const mb = out.mailboxes.find((m) => m.name === e.mailbox);
      if (!mb) throw new ConfigError(`${where}.mailbox: "${String(e.mailbox)}" is not a valid mailbox`);
      if (!mb.smtp) throw new ConfigError(`${where}.mailbox: ${mb.name} has no smtp`);
      const agents = agentList(e.agents, `${where}.agents`);
      if (agents.length === 0) throw new ConfigError(`${where}.agents: at least one agent`);
      out.sendAs[alias] = {
        mailbox: mb.name, agents: agents.map((a) => a.toLowerCase()),
        fromName: optionalText(e.from_name, `${where}.from_name`, 100, false),
        signature: optionalText(e.signature, `${where}.signature`, 500, true),
        mode: (e.mode as SendMode | undefined) ?? null,
      };
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      out.sendAsErrors[alias] = err.message;
    }
  }
}

/**
 * Parse and validate routing.yaml. Throws ConfigError for a file-scope error; imap and mailbox
 * errors are returned inside `imap` so the rest keeps running.
 */
export function parseRouting(data: unknown): RoutingConfig {
  if (data === null || data === undefined) return { routes: {}, defaults: {}, imap: null };
  if (!isObj(data)) throw new ConfigError('routing file must be a map');
  const secrets = secretKeyPaths(data);
  if (secrets.length > 0) {
    throw new ConfigError(`secrets do not belong in the routing file (found ${secrets.join(', ')}); put them in the credentials file`);
  }
  knownKeys(data, ['routes', 'defaults', 'imap'], 'routing file');
  const routes = parseRoutes(data.routes);
  const defaults = parseDefaults(data.defaults);
  const imap = data.imap === undefined || data.imap === null ? null : parseImap(data.imap, routes, defaults);
  const allowedRecipients = parseAllowedRecipients(data.imap);
  // A bad timers or heartbeat value refuses the imap section (IMAP and SMTP stop, the process and Mandrill keep
  // running, /health shows the path): a timer that silently does nothing would be a missed alarm (spec 3.9)
  let timers: TimersConfig | null = null;
  let heartbeat: HeartbeatConfig | null = null;
  try {
    timers = parseTimers(isObj(data.imap) ? data.imap.timers : undefined);
    heartbeat = parseHeartbeat(isObj(data.imap) ? data.imap.heartbeat : undefined);
  } catch (err) {
    if (!(err instanceof ConfigError) || !imap) throw err;
    imap.error ??= err.message;
    timers = null;
    heartbeat = null;
  }
  return { routes, defaults, imap, ...(allowedRecipients ? { allowedRecipients } : {}), ...(timers ? { timers } : {}), ...(heartbeat ? { heartbeat } : {}) };
}

/** One bare agent name (a timer target) */
function oneAgent(raw: unknown, where: string): string {
  if (typeof raw !== 'string') throw new ConfigError(`${where} must be one agent name`);
  return agentList(raw, where)[0];
}

function localMinutes(raw: unknown, where: string): number {
  const min = parseHhmm(raw);
  if (min === null || min >= 1440) throw new ConfigError(`${where} must be a local time "HH:MM" (00:00 to 23:59)`);
  return min;
}

/** `imap.timers` (spec 3.6, 3.9). Throws ConfigError for a bad value. */
function parseTimers(raw: unknown): TimersConfig | null {
  if (raw === undefined || raw === null) return null;
  if (!isObj(raw)) throw new ConfigError('imap.timers must be a map');
  knownKeys(raw, ['watchdog', 'postmaster_digest', 'sent_report'], 'imap.timers');
  const out: TimersConfig = { watchdog: null, digest: null, sentReport: null };
  if (raw.watchdog !== undefined) {
    const w = raw.watchdog;
    const where = 'imap.timers.watchdog';
    if (!isObj(w)) throw new ConfigError(`${where} must be { ack_within, escalate_to, poll_stale_after, cursor_stuck_after }`);
    knownKeys(w, ['ack_within', 'escalate_to', 'poll_stale_after', 'cursor_stuck_after'], where);
    const ackWithinMs = w.ack_within === undefined ? WATCHDOG_DEFAULTS.ackWithinMs : parseDuration(w.ack_within);
    if (ackWithinMs === null) throw new ConfigError(`${where}.ack_within must be a duration of at least 1m ("15m")`);
    const escalateTo = agentList(w.escalate_to, `${where}.escalate_to`);
    if (escalateTo.length === 0) throw new ConfigError(`${where}.escalate_to is required (at least one agent)`);
    out.watchdog = {
      ackWithinMs,
      escalateTo: [...new Set(escalateTo)],
      pollStaleAfter: positiveInt(w.poll_stale_after, WATCHDOG_DEFAULTS.pollStaleAfter, `${where}.poll_stale_after`),
      cursorStuckAfter: positiveInt(w.cursor_stuck_after, WATCHDOG_DEFAULTS.cursorStuckAfter, `${where}.cursor_stuck_after`),
    };
  }
  if (raw.postmaster_digest !== undefined) {
    const d = raw.postmaster_digest;
    const where = 'imap.timers.postmaster_digest';
    if (!isObj(d)) throw new ConfigError(`${where} must be { at, to }`);
    knownKeys(d, ['at', 'to'], where);
    out.digest = { atMin: localMinutes(d.at, `${where}.at`), to: oneAgent(d.to, `${where}.to`) };
  }
  if (raw.sent_report !== undefined) {
    const r = raw.sent_report;
    const where = 'imap.timers.sent_report';
    if (!isObj(r)) throw new ConfigError(`${where} must be { day, at, to }`);
    knownKeys(r, ['day', 'at', 'to'], where);
    const day = DAYS.indexOf(String(r.day ?? '').toLowerCase());
    if (day < 0) throw new ConfigError(`${where}.day must be a day name (mon, tue, ...)`);
    out.sentReport = { day, atMin: localMinutes(r.at, `${where}.at`), to: oneAgent(r.to, `${where}.to`) };
  }
  return out;
}

/** `imap.heartbeat` (spec 3.13). Throws ConfigError for a bad value. */
function parseHeartbeat(raw: unknown): HeartbeatConfig | null {
  if (raw === undefined || raw === null) return null;
  const where = 'imap.heartbeat';
  if (!isObj(raw)) throw new ConfigError(`${where} must be { every, healthy_poll_within }`);
  knownKeys(raw, ['every', 'healthy_poll_within'], where);
  const everyMs = raw.every === undefined ? HEARTBEAT_DEFAULTS.everyMs : parseDuration(raw.every);
  if (everyMs === null) throw new ConfigError(`${where}.every must be a duration of at least 1m`);
  const healthyWithinMs = raw.healthy_poll_within === undefined ? HEARTBEAT_DEFAULTS.healthyWithinMs : parseDuration(raw.healthy_poll_within);
  if (healthyWithinMs === null) throw new ConfigError(`${where}.healthy_poll_within must be a duration of at least 1m`);
  return { everyMs, healthyWithinMs };
}

/**
 * PLATFORM_URL, COMPANY_ID and `platform.gateway_token` (spec 3.9, 3.13). Unset PLATFORM_URL: no heartbeat. A bad
 * value is an error by its key name only (never the value, never the token); the gateway is then unhealthy and sends
 * no beat, so the platform raises its alarm.
 */
export function parsePlatform(url: string | undefined, companyId: string | undefined, token: unknown): { platform: PlatformConfig | null; error: string | null } {
  const u = (url ?? '').trim();
  if (!u) return { platform: null, error: null };
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    return { platform: null, error: 'PLATFORM_URL: not a URL' };
  }
  // The token goes in the request: never over plain HTTP, never to a URL that carries its own credentials
  if (parsed.protocol !== 'https:') return { platform: null, error: 'PLATFORM_URL: must be https://' };
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return { platform: null, error: 'PLATFORM_URL: no credentials, query or fragment' };
  const id = (companyId ?? '').trim();
  if (!id) return { platform: null, error: 'COMPANY_ID: required when PLATFORM_URL is set' };
  if (typeof token !== 'string' || !token.trim()) return { platform: null, error: 'platform.gateway_token: required in the credentials file when PLATFORM_URL is set' };
  return { platform: { url: u.replace(/\/+$/, ''), companyId: id, token: token.trim() }, error: null };
}

/**
 * A file-scope error on purpose: a broken allow-list must refuse the file (and a reload), never leave outbound
 * open. (An error inside the imap section only stops IMAP and SMTP; Mandrill would still send.)
 */
function parseAllowedRecipients(imap: unknown): string[] | null {
  const outbound = isObj(imap) ? imap.outbound : undefined;
  if (outbound === undefined || outbound === null) return null;
  // A misspelt key or a list-shaped outbound would otherwise drop the allow-list for Mandrill
  if (!isObj(outbound)) throw new ConfigError('imap.outbound must be a map');
  knownKeys(outbound, ['send_as', 'allowed_recipients'], 'imap.outbound');
  const raw = outbound.allowed_recipients;
  if (raw === undefined) return null;
  const where = 'imap.outbound.allowed_recipients';
  if (!Array.isArray(raw) || raw.length === 0) throw new ConfigError(`${where} must be a list of addresses or @domains (leave it out for no restriction)`);
  return raw.map((s, i) => {
    const v = String(s ?? '').trim().toLowerCase();
    if (!(ADDRESS.test(v) || /^@[^@\s]+\.[^@\s]+$/.test(v))) throw new ConfigError(`${where}[${i}]: "${String(s)}" must be an address or @domain`);
    return v;
  });
}

/** Mailbox credentials from the credentials file's `mailboxes` section; bad entries are left out. */
export function parseMailboxCredentials(raw: unknown): Record<string, MailboxCredential> {
  const out: Record<string, MailboxCredential> = {};
  if (!isObj(raw)) return out;
  for (const [name, c] of Object.entries(raw)) {
    if (!isObj(c)) continue;
    const password = c.app_password ?? c.password;
    if (typeof c.username !== 'string' || !c.username) continue;
    // Either an app password or an OAuth sign-in (G1), never both: which one would be used must not be a guess
    if (c.oauth !== undefined) {
      const oauth = password === undefined ? parseOAuth(c.oauth) : null;
      if (oauth) out[name] = { username: c.username, password: '', token: new TokenSource(name, oauth) };
    } else if (typeof password === 'string' && password) {
      out[name] = { username: c.username, password };
    }
  }
  return out;
}

/** Mailboxes whose credential is missing are moved to mailboxErrors (they never start). */
export function requireCredentials(imap: ImapConfig, creds: Record<string, MailboxCredential>): void {
  imap.mailboxes = imap.mailboxes.filter((mb) => {
    if (Object.hasOwn(creds, mb.credential)) return true;
    imap.mailboxErrors[mb.name] = `imap.mailboxes.${mb.name}: credential "${mb.credential}" is not in the credentials file (mailboxes.${mb.credential}.username and app_password, or username and oauth)`;
    return false;
  });
}

export type MailMode = 'off' | 'shadow' | 'live';

export function parseMailMode(raw: string | undefined, key: string): MailMode {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'off') return 'off';
  if (v === 'shadow' || v === 'live') return v;
  throw new ConfigError(`${key} must be off, shadow or live (got "${raw}")`);
}

/** One reason the gateway would refuse a routing file or a part of it (G3: AI Maestro shows it next to the control) */
export interface RoutingIssue {
  /** file: the whole file is refused; imap: the imap section; mailbox: one mailbox; send_as: one send-as alias */
  scope: 'file' | 'imap' | 'mailbox' | 'send_as';
  /** The mailbox name or the alias, for mailbox and send_as */
  name?: string;
  message: string;
}

/** Every refused part of a parsed routing file */
export function routingIssues(r: RoutingConfig): RoutingIssue[] {
  if (!r.imap) return [];
  return [
    ...(r.imap.error ? [{ scope: 'imap' as const, message: r.imap.error }] : []),
    ...Object.entries(r.imap.mailboxErrors).map(([name, message]) => ({ scope: 'mailbox' as const, name, message })),
    ...Object.entries(r.imap.sendAsErrors).map(([name, message]) => ({ scope: 'send_as' as const, name, message })),
  ];
}

/**
 * The gateway's own check of a routing file (G3): parseRouting, then requireCredentials when the credential names
 * the gateway will have are given (names only, never a secret). ok means the gateway takes every part of it.
 */
export function validateRouting(data: unknown, credentialNames?: string[]): { ok: boolean; errors: RoutingIssue[] } {
  // The gateway starts with an empty file, but a reload refuses one: a writer never means it
  if (data === null || data === undefined) return { ok: false, errors: [{ scope: 'file', message: 'routing file is empty' }] };
  let r: RoutingConfig;
  try {
    r = parseRouting(data);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    return { ok: false, errors: [{ scope: 'file', message: err.message }] };
  }
  if (r.imap && credentialNames) {
    requireCredentials(r.imap, Object.fromEntries(credentialNames.map((n) => [n, { username: '', password: '' }])));
  }
  const errors = routingIssues(r);
  return { ok: errors.length === 0, errors };
}
