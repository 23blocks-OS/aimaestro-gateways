/**
 * Runs the IMAP transport (MAIL_IMAP_MODE=shadow|live): every tick, for each valid mailbox, the
 * groups (and spam folder) whose schedule is due are polled on one connection, one after another.
 *
 * Login refused 3 times in a row: that mailbox pauses 60 minutes (the provider must not lock the
 * account), persisted so a restart does not reset it. Network or protocol errors back off 1, 2, 5,
 * 10 minutes. State lives in STATE_DIR (shadow: STATE_DIR/shadow, never read in live mode); an
 * unreadable state file stops IMAP and says why in /health.
 */

import fs from 'fs';
import path from 'path';
import { ImapFlowMailbox, isAuthFailure, type MailboxClient } from './imap-client.js';
import { MailboxPoll, FirstRunRefused, cursorKey, SPAM_CURSOR, type Due } from './imap-engine.js';
import { isDue } from './imap-schedule.js';
import { StateStore, StateCorruptError, emptyCursor, readSeedFile, count } from './imap-state.js';
import { deliverAlert, deliverInbound, type ReportAlert } from './deliver.js';
import { resolveImapAgents, type RouteResult } from './router.js';
import { errLine, errLineWithout } from './log-hygiene.js';
import { FailureTracker } from './failure-tracker.js';
import type { InboundEmail } from './inbound-email.js';
import type { MailboxState } from './imap-state.js';
import type { MailboxConfig, MailboxCredential } from './mail-config.js';
import type { SecurityConfig } from './content-security.js';
import type { GatewayConfig } from './types.js';
import { credentialSecrets, OAuthRevoked, OAUTH_REVOKED } from './oauth.js';

export const LOGIN_FAILURES_BEFORE_PAUSE = 3;
export const LOGIN_PAUSE_MS = 60 * 60_000;
export const NETWORK_BACKOFF_MS = [1, 2, 5, 10].map((m) => m * 60_000);
/** With no group due (outside business hours), each mailbox still logs in and EXAMINEs this often (spec 3.13 rule 2) */
export const KEEPALIVE_MS = 5 * 60_000;

export interface ServiceDeps {
  config: GatewayConfig;
  securityConfig: () => SecurityConfig;
  makeClient?: (mb: MailboxConfig, cred: MailboxCredential) => MailboxClient;
  deliver?: (email: InboundEmail, target: RouteResult) => Promise<unknown>;
  alert?: (a: ReportAlert, target: RouteResult) => Promise<unknown>;
  /** After each delivery AI Maestro took (the urgent watchdog records it, spec 3.6); must not throw */
  onDelivered?: (email: InboundEmail, target: RouteResult, result: unknown) => void;
  now?: () => Date;
  log?: (line: string) => void;
  tickMs?: number;
  seedFile?: string;
  /** Test seam: the overall time limit of one body read (default BODY_TIMEOUT_MS) */
  bodyTimeoutMs?: number;
}

/** One mailbox as monitoring sees it (health.ts); the state is read, never changed */
export interface MailboxStatus {
  cfg: MailboxConfig;
  st: MailboxState | null;
  /** Why it is stopped until a restart (a refused first run) */
  stopped: string | null;
  loginPausedUntil: string | null;
  backoffUntil: number | null;
}

export interface ImapStatus {
  mode: 'shadow' | 'live';
  /** The state file and its .bak are unreadable: IMAP is stopped */
  stateError: boolean;
  mailboxes: MailboxStatus[];
  /** Deliveries to AI Maestro failing (since, last failure); null while the last one worked or nothing waits */
  deliveryFailing: { since: number; lastAt: number } | null;
  startedAt: number;
}

export interface MailboxHealth {
  error?: string;
  loginPausedUntil?: string;
  backoffUntil?: string;
  lastError?: string;
  lastPollOk: Record<string, string | null>;
}

/** The leading config path of an error message ("imap.mailboxes.x.host is required" -> "imap.mailboxes.x.host"); no value, no alias */
export function configPath(message: string): string {
  return (message.match(/^[\w.\-[\]]+/)?.[0] ?? '').replace(/\.$/, '') || 'mailbox';
}

export class ImapService {
  readonly mode: 'shadow' | 'live';
  private store: StateStore | null = null;
  private error: string | null = null;
  /** Mailboxes stopped until a restart (a refused first run), with the reason */
  private stopped = new Map<string, string>();
  private backoff = new Map<string, { step: number; until: number; lastError: string }>();
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private now: () => Date;
  private log: (line: string) => void;
  private seed: ReturnType<typeof readSeedFile>;
  private delivery = new FailureTracker();
  private readonly startedAt: number;

  constructor(private d: ServiceDeps) {
    if (d.config.imapMode === 'off') throw new Error('IMAP is off');
    this.mode = d.config.imapMode;
    this.now = d.now ?? (() => new Date());
    this.log = d.log ?? ((l) => console.log(l));
    this.seed = readSeedFile(d.seedFile);
    this.startedAt = this.now().getTime();
    try {
      this.store = new StateStore(this.stateDir());
      fs.rmSync(this.tmpDir(), { recursive: true, force: true });
    } catch (err) {
      if (!(err instanceof StateCorruptError)) throw err;
      this.error = err.message;
      this.log(`[IMAP] STOPPED: ${err.message}`);
    }
  }

  /** Messages being parsed (spec 3.8); emptied at start */
  private tmpDir(): string {
    return path.join(this.stateDir(), 'tmp');
  }

  private stateDir(): string {
    return this.mode === 'shadow' ? path.join(this.d.config.stateDir, 'shadow') : this.d.config.stateDir;
  }

  start(): () => void {
    this.log(`[IMAP] ${this.mode} mode; state in ${this.stateDir()}`);
    const loop = () => { void this.tick(); };
    loop();
    this.timer = setInterval(loop, this.d.tickMs ?? 30_000);
    this.timer.unref?.();
    return () => { if (this.timer) clearInterval(this.timer); this.timer = null; };
  }

  /** One pass over every mailbox; never throws. */
  async tick(): Promise<void> {
    if (this.running || !this.store) return;
    this.running = true;
    try {
      const imap = this.d.config.routing.imap;
      if (!imap || imap.error) return;
      for (const mb of imap.mailboxes) {
        try {
          await this.pollMailbox(mb);
        } catch (err) {
          this.log(`[IMAP] ${mb.name}: unexpected error: ${errLine(err)}`);
        }
      }
      // Nothing waits for a retry (delivered or dead-lettered): deliveries are not failing any more
      const waiting = imap.mailboxes.some((mb) => {
        const st = this.store!.state.mailboxes[mb.name];
        return !!st && (Object.values(st.cursors).some((c) => Object.keys(c.retries).length > 0) || st.held.some((h) => h.attempts > 0));
      });
      if (!waiting) this.delivery.ok();
    } finally {
      this.running = false;
    }
  }

  private due(mb: MailboxConfig, now: Date): Due {
    const imap = this.d.config.routing.imap!;
    const st = this.store!.mailbox(mb.name);
    const mark = (key: string) => st.cursors[key] ?? emptyCursor();
    return {
      groups: mb.groups.filter((g) => isDue(imap.schedules[g.schedule], mark(cursorKey(mb.folder, g.name)), now, imap.timezone, imap.businessHours)).map((g) => g.name),
      spam: mb.spam.mode !== 'ignore' && isDue(mb.spam.schedule, mark(SPAM_CURSOR), now, imap.timezone, imap.businessHours),
    };
  }

  private async pollMailbox(mb: MailboxConfig): Promise<void> {
    const store = this.store!;
    const imap = this.d.config.routing.imap!;
    const now = this.now();
    const st = store.mailbox(mb.name);
    if (st.login.pausedUntil && new Date(st.login.pausedUntil).getTime() > now.getTime()) return;
    const bo = this.backoff.get(mb.name);
    if (bo && bo.until > now.getTime()) return;
    if (this.stopped.has(mb.name)) return;

    const due = this.due(mb, now);
    const nothingDue = due.groups.length === 0 && !due.spam;
    const lastOk = st.login.lastOkAt ? new Date(st.login.lastOkAt).getTime() : 0;
    // Outside business hours no group may be due: log in and EXAMINE anyway, so a broken login shows (spec 3.13)
    if (nothingDue && now.getTime() - lastOk < KEEPALIVE_MS) return;
    const cred = Object.hasOwn(this.d.config.mailboxCredentials, mb.credential) ? this.d.config.mailboxCredentials[mb.credential] : undefined;
    if (!cred) return; // config validation already reported it
    // A revoked sign-in (here or by a send) stops the mailbox until a restart brings a new token
    if (cred.token?.revoked) return this.stopRevoked(mb.name);

    const client = (this.d.makeClient ?? ((m, c) => new ImapFlowMailbox({ host: m.host, port: m.port, username: c.username, password: c.password, token: c.token })))(mb, cred);
    try {
      try {
        await client.connect();
      } catch (err) {
        if (isAuthFailure(err)) {
          st.login.failures++;
          count(st, now, 'login-failed');
          if (st.login.failures >= LOGIN_FAILURES_BEFORE_PAUSE) {
            st.login.pausedUntil = new Date(now.getTime() + LOGIN_PAUSE_MS).toISOString();
            st.login.failures = 0;
            this.log(`[IMAP] ${mb.name}: ALARM login refused ${LOGIN_FAILURES_BEFORE_PAUSE} times in a row; polling paused until ${st.login.pausedUntil}`);
          } else {
            this.log(`[IMAP] ${mb.name}: login refused (${st.login.failures}/${LOGIN_FAILURES_BEFORE_PAUSE})`);
          }
          store.save();
          return;
        }
        throw err;
      }
      st.login = { failures: 0, pausedUntil: null, lastOkAt: now.toISOString() };
      store.save();
      if (nothingDue) {
        await client.openFolder(mb.folder);
        this.backoff.delete(mb.name);
        return;
      }
      const seedFor = this.seed?.[mb.name];
      await new MailboxPoll({
        mb, imap,
        routes: this.d.config.routing.routes,
        defaults: this.d.config.routing.defaults,
        addressOf: (agent) => `${agent}@${this.d.config.amp.tenant}.aimaestro.local`,
        client, st,
        save: () => store.save(),
        resolve: (alias, from, tenant, authenticated) => resolveImapAgents(alias, from, tenant, this.d.config, authenticated),
        deliver: (email, target) => this.deliver(email, target),
        alert: this.d.alert ?? ((a, target) => deliverAlert(a, target, { config: this.d.config, securityConfig: this.d.securityConfig() })),
        shadow: this.mode === 'shadow',
        stageRoot: this.tmpDir(),
        // Spec 3.2: in live mode a mailbox with no state takes a first run only while none of its aliases is live
        firstRunAllowed: this.mode === 'shadow' || this.d.config.allowFirstRun || !mb.liveAliases.some((l) => l.untilUid === null),
        liveOnly: this.mode === 'live',
        operatorEmails: this.d.securityConfig().operatorEmails,
        now: this.now,
        log: this.log,
        seed: seedFor ? (folder) => seedFor[folder] : undefined,
        bodyTimeoutMs: this.d.bodyTimeoutMs,
      }).run(due, imap.schedules);
      this.backoff.delete(mb.name);
    } catch (err) {
      if (err instanceof FirstRunRefused) {
        this.stopped.set(mb.name, err.message);
        this.log(`[IMAP] ${err.message}`);
        return;
      }
      if (err instanceof OAuthRevoked) return this.stopRevoked(mb.name);
      const step = Math.min((bo?.step ?? -1) + 1, NETWORK_BACKOFF_MS.length - 1);
      const until = now.getTime() + NETWORK_BACKOFF_MS[step];
      // The server's error text could echo the login: the password never reaches /health or the log
      // The password is taken out of the raw text, before errLine cuts or reflows it; /health gets the code only
      const e = err as { message?: unknown; code?: unknown; name?: unknown };
      const line = errLineWithout(err, credentialSecrets(cred));
      const word = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(v) ? v : null);
      const kind = (err as object | null)?.constructor?.name;
      const code = word(e?.code) ?? (e?.name !== 'Error' ? word(e?.name) : null) ?? (kind !== 'Error' ? word(kind) : null) ?? 'network-error';
      this.backoff.set(mb.name, { step, until, lastError: code });
      this.log(`[IMAP] ${mb.name}: poll failed (${line}); next try in ${NETWORK_BACKOFF_MS[step] / 60_000} min`);
    } finally {
      await client.close().catch(() => {});
    }
  }

  private stopRevoked(name: string): void {
    if (this.stopped.has(name)) return;
    this.stopped.set(name, OAUTH_REVOKED);
    this.log(`[IMAP] ${name}: STOPPED: the OAuth sign-in was revoked or expired (oauth-revoked); polling stops until a restart with a new sign-in`);
  }

  /** One delivery to AI Maestro; tracks since when deliveries fail (spec 3.13 healthy rule 5). */
  private async deliver(email: InboundEmail, target: RouteResult): Promise<unknown> {
    const send = this.d.deliver ?? ((e, t) => deliverInbound(e, t, { config: this.d.config, securityConfig: this.d.securityConfig() }));
    const r = await this.delivery.track(() => this.now().getTime(), () => send(email, target));
    try {
      this.d.onDelivered?.(email, target, r);
    } catch (err) {
      this.log(`[IMAP] after-delivery hook failed: ${errLine(err)}`);
    }
    return r;
  }

  /** What monitoring reads (health.ts): every valid mailbox with its state; nothing is copied or changed. */
  status(): ImapStatus {
    const imap = this.d.config.routing.imap;
    return {
      mode: this.mode,
      stateError: this.error !== null,
      mailboxes: (imap?.mailboxes ?? []).map((cfg) => {
        const st = this.store?.state.mailboxes[cfg.name] ?? null;
        const bo = this.backoff.get(cfg.name);
        return { cfg, st, stopped: this.stopped.get(cfg.name) ?? null, loginPausedUntil: st?.login.pausedUntil ?? null, backoffUntil: bo ? bo.until : null };
      }),
      deliveryFailing: this.delivery.snapshot(),
      startedAt: this.startedAt,
    };
  }

  /** For /health: mode, why IMAP or a mailbox is stopped, last good poll per cursor. */
  health(): { mode: string; error: string | null; mailboxes: Record<string, MailboxHealth> } {
    const imap = this.d.config.routing.imap;
    const out: Record<string, MailboxHealth> = {};
    // /health has no token: the path and an error code only, never a value or an alias (spec 3.9); the log has it all
    for (const [name, why] of Object.entries(imap?.mailboxErrors ?? {})) out[name] = { error: `config-error at ${configPath(why)}`, lastPollOk: {} };
    for (const mb of imap?.mailboxes ?? []) {
      const st = this.store?.mailbox(mb.name);
      const bo = this.backoff.get(mb.name);
      out[mb.name] = {
        ...(this.stopped.has(mb.name) ? { error: this.stopped.get(mb.name) } : {}),
        lastPollOk: Object.fromEntries(Object.entries(st?.cursors ?? {}).map(([k, c]) => [k, c.lastPollOkAt])),
        ...(st?.login.pausedUntil ? { loginPausedUntil: st.login.pausedUntil } : {}),
        ...(bo ? { backoffUntil: new Date(bo.until).toISOString(), lastError: bo.lastError } : {}),
      };
    }
    return { mode: this.mode, error: this.error ? 'state-error' : imap?.error ? `config-error at ${configPath(imap.error)}` : null, mailboxes: out };
  }
}
