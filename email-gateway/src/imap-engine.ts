/**
 * One poll of one IMAP mailbox (spec 3.2, 3.4, 3.4.1, 3.5): the due groups of its folder, held mail
 * whose agent left the hold list, and the spam folder. No sockets or timers in here: the mailbox
 * client, the delivery, the state store and the clock are passed in, so every rule is testable.
 *
 * Per group cursor { uidValidity, lastUid, retries }:
 *  - first run (no cursor): cursor to the newest UID, nothing announced;
 *  - UIDVALIDITY changed: logged loudly, cursor to the newest UID, no replay (the delivery keys still hold);
 *  - a failed delivery stops the group's batch at that mail and the cursor stays below it; after
 *    max_send_retries the mail is dead-lettered and the cursor moves on;
 *  - state is saved after every mail.
 * Mail for an agent on the hold list is recorded (not delivered, not dead-lettered, flags untouched)
 * and delivered when the agent leaves the list; the cursor moves past it.
 */

import fs from 'fs';
import path from 'path';
import { randomUUID, createHash } from 'crypto';
import type { MailboxClient, FolderInfo, HeaderItem } from './imap-client.js';
import { classifySender, type Classification } from './imap-trust.js';
import { matchAliases, parseHeaders, readBody, BodyTimeout, type ParsedHeaders, type AliasHit, type Body } from './imap-mail.js';
import { markRun } from './imap-schedule.js';
import { count, emptyCursor, type CursorState, type HeldRecord, type MailboxState } from './imap-state.js';
import { domainOf, type InboundEmail } from './inbound-email.js';
import type { ReportAlert } from './deliver.js';
import { errLine } from './log-hygiene.js';
import type { ImapConfig, MailboxConfig, RouteEntry, DefaultEntry, Schedule } from './mail-config.js';
import { senderMatches, type RouteResult } from './router.js';

export interface EngineDeps {
  mb: MailboxConfig;
  imap: ImapConfig;
  routes: Record<string, RouteEntry>;
  defaults: Record<string, DefaultEntry>;
  /** <agent>@<tenant>.aimaestro.local */
  addressOf: (agent: string) => string;
  client: MailboxClient;
  st: MailboxState;
  save: () => void;
  /** senderAuthenticated: our server vouched for the From domain (sender rules need it) */
  resolve: (alias: string, from: string, tenant: string, senderAuthenticated: boolean) => Promise<RouteResult[]>;
  deliver: (email: InboundEmail, target: RouteResult) => Promise<unknown>;
  /** A bounce or complaint alert (headers only, no body) to one of the mailbox's alert agents */
  alert: (a: ReportAlert, target: RouteResult) => Promise<unknown>;
  /** The longest a message body may take to read (a stalled server must not hold the poll); default BODY_TIMEOUT_MS */
  bodyTimeoutMs?: number;
  /** Shadow mode: classify, route and log; deliver nothing, save no attachment */
  shadow: boolean;
  /** Where attachments are staged while a mail is delivered */
  stageRoot: string;
  operatorEmails: string[];
  now: () => Date;
  log: (line: string) => void;
  batchLimit?: number;
  /** IMAP_SEED_FILE: the cursor a new cursor of this folder starts at, when its UIDVALIDITY matches */
  seed?: (folder: string) => { uidValidity: number; lastUid: number } | undefined;
  /**
   * May a mailbox with no cursor at all take the first-run path (cursor to the newest UID)? False in
   * live mode unless MAIL_ALLOW_FIRST_RUN=true: a lost state disk must never become a silent skip (spec 3.2, 3.8).
   */
  firstRunAllowed: boolean;
  /**
   * Live mode: deliver a target only when its alias (or "default" for unmatched mail) has a live_aliases
   * entry for this folder covering the UID (spec 3.4 step 6, section 8). Others are logged as in shadow mode.
   */
  liveOnly: boolean;
}

type Target = { alias: string; route: RouteResult; live: string };

/** A live mailbox with no state refused the first run; it stays stopped until an operator decides. */
export class FirstRunRefused extends Error {}

export interface Due { groups: string[]; spam: boolean }

type Outcome = 'done' | 'retry';

export const SPAM_CURSOR = '#spam';

/** Group cursors are per folder and group; the spam cursor is one per mailbox (its folder may be found by flag). */
export function cursorKey(folder: string, name: string): string {
  return name === SPAM_CURSOR ? SPAM_CURSOR : `${folder}#${name}`;
}

/** The delivery key: the Message-ID, or (none) one unique per mailbox, folder and UID (spec 3.2). */
function mailKey(p: ParsedHeaders | null, mb: string, folder: string, uidValidity: number, uid: number): string {
  return p?.messageId || `uid-${mb}-${folder}-${uidValidity}-${uid}`;
}

/** What logs and records keep of a Message-ID: the sender wrote it, so only a short hash. */
/** An entry's from_uid means something only in one UID numbering: the key carries the folder's UIDVALIDITY */
function liveKey(l: { folder: string; alias: string; fromUid: number }, uidValidity: number): string {
  return `${l.folder}|${l.alias}|${l.fromUid}|${uidValidity}`;
}

/** Held records kept per agent; more are not recorded (the mail stays in the mailbox), with an alarm */
export const HELD_MAX_PER_AGENT = 5000;
/** Held mails replayed per poll when a hold lifts */
export const REPLAY_PER_POLL = 50;
/** One message body read, at most: 25 MB even at 100 KB/s fits */
export const BODY_TIMEOUT_MS = 5 * 60_000;

export function idHash(messageId: string | null): string {
  return messageId ? createHash('sha256').update(messageId).digest('hex').slice(0, 12) : '-';
}

export class MailboxPoll {
  private aliasSet: Set<string>;
  private groupOf = new Map<string, string>();
  private defaultGroup: string;
  private hold: Set<string>;
  /** UID -> Message-ID of mail handled in this poll (for the dead-letter line) */
  private messageIds = new Map<number, string | null>();
  /** No cursor at all when the poll started (after a host reset): the first-run gate applies */
  private fresh = false;
  /** The host changed in this poll: live_aliases entries refer to the old server's UIDs */
  private hostChanged = false;

  constructor(private d: EngineDeps) {
    for (const g of d.mb.groups) for (const a of g.aliases) this.groupOf.set(a, g.name);
    this.defaultGroup = d.mb.groups.find((g) => g.isDefault)!.name;
    // Only this mailbox's own aliases (spec 3.4 step 1); mail for anything else is unmatched here
    this.aliasSet = new Set(this.groupOf.keys());
    this.hold = new Set(d.imap.hold);
  }

  private prefix(): string {
    return `${this.d.shadow ? '[SHADOW] ' : ''}[IMAP] ${this.d.mb.name}`;
  }

  /** imapflow marks the connection unusable before it fails the command; a body read past its time limit is a stalled server */
  private connectionTrouble(err: unknown): boolean {
    return !this.d.client.alive() || err instanceof BodyTimeout;
  }

  private onHold(t: RouteResult): boolean {
    return this.hold.has(t.agentName) || this.hold.has(t.agentAddress);
  }

  /** Run the due work. Throws on a connection or protocol error (the caller backs off). */
  async run(due: Due, schedules: Record<string, Schedule>): Promise<void> {
    const { mb, st } = this.d;
    if (st.host !== mb.host) {
      this.hostChanged = st.host !== null;
      if (st.host !== null) this.d.log(`${this.prefix()}: host changed (${st.host} -> ${mb.host}); cursors reset, first-run rule applies`);
      st.host = mb.host;
      st.cursors = {};
      // Another server numbers its UIDs anew: no accepted live_aliases entry carries over
      st.liveAccepted = [];
      this.d.save();
    }
    this.fresh = Object.keys(st.cursors).length === 0;

    const groups = mb.groups.filter((g) => due.groups.includes(g.name));
    if (groups.length > 0) {
      const info = await this.d.client.openFolder(mb.folder);
      await this.replayHeld(mb.folder, info);
      for (const g of groups) {
        await this.pollCursor(mb.folder, info, cursorKey(mb.folder, g.name), schedules[g.schedule], (item) => this.handle(item, mb.folder, info, g.name, false));
      }
    }

    if (due.spam && mb.spam.mode !== 'ignore') {
      const folder = mb.spam.folder === 'auto' ? await this.d.client.specialUse('\\Junk') : mb.spam.folder;
      if (!folder) {
        this.d.log(`${this.prefix()}: no folder has the \\Junk flag; set spam.folder by name`);
        const c = (st.cursors[SPAM_CURSOR] ??= emptyCursor());
        Object.assign(c, { folder: null, uidValidity: null }, markRun(mb.spam.schedule, this.d.now(), this.d.imap.timezone));
        this.d.save();
        return;
      }
      const info = await this.d.client.openFolder(folder);
      if (mb.spam.mode === 'deliver') await this.replayHeld(folder, info);
      await this.pollCursor(folder, info, cursorKey(folder, SPAM_CURSOR), mb.spam.schedule, (item) => this.handle(item, folder, info, SPAM_CURSOR, true));
    }
    this.pruneBodyTimeouts();
  }

  /**
   * A body-read count lives until no reader needs the mail: kept while a cursor of its folder is below it or a
   * held record points at it (so every group and the held replay see the same count), dropped once every cursor
   * passed it, or when the folder's UIDs were renumbered.
   */
  private pruneBodyTimeouts(): void {
    const { st } = this.d;
    for (const k of Object.keys(st.bodyTimeouts)) {
      const i = k.lastIndexOf('|');
      const j = k.lastIndexOf('|', i - 1);
      const folder = k.slice(0, j);
      const uidValidity = Number(k.slice(j + 1, i));
      const uid = Number(k.slice(i + 1));
      const cursors = Object.values(st.cursors).filter((c) => c.folder === folder);
      const waiting = cursors.some((c) => c.uidValidity === uidValidity && c.lastUid < uid)
        || st.held.some((h) => h.folder === folder && h.uidValidity === uidValidity && h.uid === uid);
      if (!waiting) delete st.bodyTimeouts[k];
    }
    this.d.save();
  }

  private async pollCursor(folder: string, info: FolderInfo, key: string, schedule: Schedule, handle: (item: HeaderItem) => Promise<Outcome>): Promise<void> {
    const { st, mb } = this.d;
    const newest = Math.max(0, info.uidNext - 1);
    const before = st.cursors[key]?.lastUid;
    // highest: the highest UID this poll saw. Monitoring reads pendingUids = highest - lastUid and alarms on a cursor
    // that does not move while mail waits (spec 3.13); "caught up" counts as moved.
    const finish = (c: CursorState, highest: number) => {
      const now = this.d.now();
      c.highestUid = Math.max(highest, c.lastUid);
      if (c.lastUid !== before || c.lastUid >= c.highestUid) c.cursorMovedAt = now.toISOString();
      Object.assign(c, markRun(schedule, now, this.d.imap.timezone), { lastPollOkAt: now.toISOString() });
      this.d.save();
    };
    let c = st.cursors[key];
    const existed = !!c && c.uidValidity !== null && !(c.folder != null && c.folder !== folder);
    if (!existed) {
      // The seed is for the first start only: a cursor added later (a new group, a reset) never goes back to it
      const seed = this.fresh ? this.d.seed?.(folder) : undefined;
      if (seed && seed.uidValidity === info.uidValidity) {
        c = st.cursors[key] = { ...emptyCursor(), folder, uidValidity: info.uidValidity, lastUid: Math.min(seed.lastUid, newest) };
        this.d.log(`${this.prefix()}: ${key} first run, cursor seeded at UID ${c.lastUid} from IMAP_SEED_FILE`);
        // Not finished: the mail after the seed is read in this same poll
      } else {
        if (this.fresh && !this.d.firstRunAllowed) {
          throw new FirstRunRefused(`${mb.name}: ALARM no IMAP state for this mailbox while aliases are live. A first run would skip ` +
            'every mail that arrived since the last good cursor. Restore the state file, set IMAP_SEED_FILE, or start once with MAIL_ALLOW_FIRST_RUN=true');
        }
        if (seed) this.d.log(`${this.prefix()}: ${key} IMAP_SEED_FILE UIDVALIDITY ${seed.uidValidity} does not match the folder's ${info.uidValidity}; first-run rule applies`);
        c = st.cursors[key] = { ...emptyCursor(), folder, uidValidity: info.uidValidity, lastUid: newest };
        this.d.log(`${this.prefix()}: ${key} first run, cursor set to UID ${newest}, nothing announced`);
        // A fresh mailbox past the gate: the operator allowed the first-run skip (MAIL_ALLOW_FIRST_RUN), so its entries start here
        this.acceptLive(folder, key, c, info.uidValidity, this.hostChanged, this.fresh);
        return finish(c, newest);
      }
    }
    c = c!;
    c.folder = folder;
    if (c.uidValidity !== info.uidValidity) {
      this.d.log(`${this.prefix()}: ${key} UIDVALIDITY CHANGED (${c.uidValidity} -> ${info.uidValidity}): the folder was rebuilt. Cursor moved to UID ${newest}, no replay`);
      count(st, this.d.now(), 'uidvalidity-changed');
      Object.assign(c, { uidValidity: info.uidValidity, lastUid: newest, retries: {} });
      this.acceptLive(folder, key, c, info.uidValidity, true);
      return finish(c, newest);
    }
    this.acceptLive(folder, key, c, info.uidValidity, false);

    const limit = this.d.batchLimit ?? 200;
    const uids = await this.d.client.uidsAfter(c.lastUid, limit);
    // A full batch may have more behind it (UIDNEXT - 1 bounds it); otherwise the UIDs found are all there is (UIDs of
    // deleted mail below UIDNEXT never come back, so they must not count as waiting)
    const highest = Math.max(c.lastUid, ...uids, uids.length >= limit ? newest : 0);
    const fetched = await this.d.client.fetchHeaders(uids, mb.limits.maxHeaderBytes);
    // IMAP download per day (G14; Google caps it): header blocks here, bodies where they are read
    count(st, this.d.now(), 'imap-bytes', fetched.reduce((n, i) => n + (i.header?.length ?? 0), 0));
    const items = new Map(fetched.map((i) => [i.uid, i]));
    for (const uid of uids) {
      const item = items.get(uid);
      let outcome: Outcome;
      try {
        outcome = item ? await handle(item) : 'done'; // gone between SEARCH and FETCH
      } catch (err) {
        // One mail that cannot be read or routed is retried and dead-lettered like a failed delivery; it never
        // blocks the mailbox. A dropped or stalled connection is the caller's (backoff): it never counts against the mail.
        if (this.connectionTrouble(err)) throw err;
        this.d.log(`${this.prefix()}: ${key} UID ${uid} could not be read or routed: ${errLine(err)}`);
        outcome = 'retry';
      }
      const r = String(uid);
      if (outcome === 'done') {
        c.lastUid = uid;
        delete c.retries[r];
        this.d.save();
        continue;
      }
      c.retries[r] = (c.retries[r] ?? 0) + 1;
      count(st, this.d.now(), 'delivery-retry');
      if (c.retries[r] >= mb.limits.maxSendRetries) {
        this.deadLetter(folder, uid, this.messageIds.get(uid) ?? null, `delivery failed ${c.retries[r]} times`, key === SPAM_CURSOR ? 'spam' : key.slice(folder.length + 1));
        c.lastUid = uid;
        delete c.retries[r];
        this.d.save();
        continue;
      }
      this.d.log(`${this.prefix()}: ${key} UID ${uid} delivery failed (attempt ${c.retries[r]}/${mb.limits.maxSendRetries}); retried next poll`);
      this.d.save();
      break;
    }
    finish(c, highest);
  }

  /**
   * live_aliases entries are taken once, when their cursor first meets them (spec section 8), and only when their
   * from_uid is above that cursor: mail the cursor already passed is never rescanned, so an entry at or below it is
   * refused with an alarm instead of silently missing that mail. This holds for a new cursor too (a first run, a
   * seed, a new group), except on a fresh mailbox's first run that the operator allowed. After a UIDVALIDITY change or a host change every entry of the folder is refused: its
   * from_uid counts in the old numbering. The operator issues a new entry (a new from_uid) to go live again.
   */
  private acceptLive(folder: string, key: string, c: CursorState, uidValidity: number, renumbered: boolean, firstRunSkipAllowed = false): void {
    const { st, mb } = this.d;
    const group = key === SPAM_CURSOR ? null : key.slice(folder.length + 1);
    for (const l of mb.liveAliases) {
      if (l.folder !== folder) continue;
      const g = l.alias === 'default' ? this.defaultGroup : (this.groupOf.get(l.alias) ?? this.defaultGroup);
      if (group !== null && g !== group) continue;
      const k = liveKey(l, uidValidity);
      if (st.liveAccepted.includes(k) || st.liveRefused.includes(k)) continue;
      if (!renumbered && (firstRunSkipAllowed || Math.max(l.fromUid, 1) > c.lastUid)) {
        st.liveAccepted.push(k);
        continue;
      }
      st.liveRefused.push(k);
      count(st, this.d.now(), 'live-alias-refused');
      this.d.log(`${this.prefix()}: ALARM live_aliases ${l.alias} in ${folder} from_uid ${l.fromUid} refused: ` + (renumbered
        ? 'the folder\'s UIDs were renumbered (UIDVALIDITY or host changed); issue a new entry with a from_uid above the cursor'
        : `it is not above the cursor (UID ${c.lastUid}) and the gateway does not rescan passed mail. Use a from_uid above the cursor ` +
          '(or IMAP_SEED_FILE at the old reader\'s last UID on a first start) and keep the old reader running until then'));
    }
    this.d.save();
  }

  private deadLetter(folder: string, uid: number, messageId: string | null, reason: string, group: string): void {
    const { st } = this.d;
    this.d.log(`${this.prefix()}: DEAD-LETTER ${folder} UID ${uid} Message-ID hash ${idHash(messageId)}: ${reason}`);
    // The dead-letter alarm (spec 3.13) is raised from this record: mailbox, folder, group, UID, reason
    st.deadLetters.push({ folder, uid, messageIdHash: idHash(messageId), reason, at: this.d.now().toISOString(), group });
    count(st, this.d.now(), 'dead-letter');
  }

  /** The agents one mail goes to, for the group (or the spam folder) being polled. */
  private async targets(p: ParsedHeaders, group: string, spam: boolean, authenticated: boolean): Promise<{ hits: AliasHit[]; list: Target[]; alerts: Target[] } | null> {
    const { mb } = this.d;
    const all = matchAliases(p, this.aliasSet);
    const hits = spam ? all : all.filter((h) => (this.groupOf.get(h.alias) ?? this.defaultGroup) === group);
    const unmatched = all.length === 0 && (spam || group === this.defaultGroup);
    if (hits.length === 0 && !unmatched) return null; // another group's mail
    const list: Target[] = [];
    for (const h of hits) {
      for (const route of await this.d.resolve(h.alias, p.from, mb.tenant, authenticated)) {
        if (route.fromRuleSkipped) this.d.log(`${this.prefix()}: sender rule of ${h.alias} not applied: sender (domain ${domainOf(p.from)}) not authenticated`);
        list.push({ alias: h.alias, route, live: h.alias });
      }
    }
    // Unmatched mail has no alias: never a sender-written address (it would reach logs and counters)
    const fallbackAlias = hits[0]?.alias ?? '';
    if (unmatched) {
      const agent = mb.defaultAgent ?? this.d.defaults[mb.tenant]?.agent;
      if (agent) list.push({ alias: fallbackAlias, route: this.local(agent, mb.defaultAgent ? 'mailbox-default' : 'default'), live: 'default' });
    }
    const seen = new Set<string>();
    const unique = (t: Target) => !seen.has(t.route.agentAddress) && !!seen.add(t.route.agentAddress);
    const routed = list.filter(unique);
    // Alert agents get a short notice, never the report itself; an agent that already gets the mail needs none
    const alerts = p.report ? mb.alerts[p.report].map((agent) => ({ alias: fallbackAlias, route: this.local(agent, 'default'), live: hits[0]?.alias ?? 'default' })) : [];
    return { hits, list: routed, alerts: alerts.filter(unique) };
  }

  /**
   * urgent_rules: an authenticated sender with a matching subject prefix makes the mail urgent, at most
   * maxPerHour mails an hour per rule (an alert storm must not flood the agent). Over the cap: normal priority.
   * A retried mail keeps the decision it got the first time.
   */
  private urgentByRule(alias: string, p: ParsedHeaders, authenticated: boolean, key: string): boolean {
    const route = this.d.routes[alias];
    if (!route || !authenticated) return false;
    const now = this.d.now().getTime();
    const subject = (p.subject ?? '').trim().toLowerCase();
    for (const [i, r] of route.urgentRules.entries()) {
      if (!senderMatches(p.from, r.from) || !subject.startsWith(r.subjectPrefix)) continue;
      const hits = (this.d.st.urgentHits[`${alias}#${i}`] ??= []).filter((h) => now - h.at < 3_600_000);
      this.d.st.urgentHits[`${alias}#${i}`] = hits;
      // shortcut: a decision is kept for the 1-hour window only; a mail retried after that is judged again
      const seen = hits.find((h) => h.key === key);
      if (seen) return seen.urgent !== false;
      if (hits.filter((h) => h.urgent !== false).length >= r.maxPerHour) {
        this.d.log(`${this.prefix()}: urgent rule ${i} of ${alias} over its cap (${r.maxPerHour} an hour); delivered at normal priority`);
        count(this.d.st, this.d.now(), `urgent-capped:${alias}`);
        hits.push({ key, at: now, urgent: false });
        return false;
      }
      hits.push({ key, at: now });
      return true;
    }
    return false;
  }

  /** Is this alias live on the gateway for this folder and UID? */
  private isLive(alias: string, folder: string, uid: number, uidValidity: number): boolean {
    return this.d.mb.liveAliases.some((l) => l.alias === alias && l.folder === folder && uid >= l.fromUid && (l.untilUid === null || uid < l.untilUid)
      && this.d.st.liveAccepted.includes(liveKey(l, uidValidity)));
  }

  private local(agent: string, matchType: RouteResult['matchType']): RouteResult {
    return { agentAddress: this.d.addressOf(agent), agentName: agent, displayName: agent, matchType, urgent: false };
  }

  private async handle(item: HeaderItem, folder: string, info: FolderInfo, group: string, spam: boolean): Promise<Outcome> {
    const { mb, st } = this.d;
    const now = this.d.now();
    const where = `${folder} UID ${item.uid}`;
    if (!item.header) {
      this.deadLetter(folder, item.uid, null, `header block over ${mb.limits.maxHeaderBytes} bytes, skipped`, spam ? 'spam' : group);
      return 'done';
    }
    const p = await parseHeaders(item.header);
    if (!p) {
      this.deadLetter(folder, item.uid, null, 'header unparseable, skipped', spam ? 'spam' : group);
      return 'done';
    }
    const key = mailKey(p, mb.name, folder, info.uidValidity, item.uid);
    this.messageIds.set(item.uid, p.messageId);

    if (spam && mb.spam.mode === 'count') {
      const hits = matchAliases(p, this.aliasSet);
      for (const a of hits.length ? hits.map((h) => h.alias) : ['none']) count(st, now, `spam:${a}:${domainOf(p.from)}`);
      return 'done';
    }

    const cls = classifySender(p.from, p.headers, { allowlist: [...this.d.operatorEmails, ...mb.operatorSenders], authservId: mb.authservId });
    const t = await this.targets(p, group, spam, cls.via !== undefined);
    if (!t) return 'done';

    for (const id of cls.seenIds) count(st, now, `authserv:${id}`);

    const aliasLabel = t.hits.map((h) => h.alias).join(',') || 'default';
    if (cls.cls === 'spoofed') {
      // Quarantined: nothing the sender wrote goes anywhere; a record for the postmaster digest
      st.spoofed.push({ folder, uid: item.uid, messageIdHash: idHash(p.messageId), alias: aliasLabel, senderDomain: domainOf(p.from), reason: cls.reason, at: now.toISOString() });
      count(st, now, `spoofed:${aliasLabel}`);
      // Capped per mailbox (max_spoofed_records): the oldest records go, counted for the digest
      const over = st.spoofed.length - mb.limits.maxSpoofedRecords;
      if (over > 0) {
        st.spoofed.splice(0, over);
        count(st, now, 'spoofed-records-dropped', over);
      }
      this.d.log(`${this.prefix()}: ${where} QUARANTINED spoofed sender (domain ${domainOf(p.from)}, alias ${aliasLabel}): ${cls.reason}`);
      return 'done';
    }

    let list = t.list;
    let alerts = t.alerts;
    if (this.d.liveOnly) {
      // Not live: one shadow-style line, nothing delivered, nothing recorded
      const live = (y: Target) => this.isLive(y.live, folder, item.uid, info.uidValidity);
      for (const x of [...list, ...alerts].filter((y) => !live(y))) {
        this.d.log(`${this.prefix()}: ${folder} group=${group} UID=${item.uid} alias=${x.live} agent=${x.route.agentName} rule=${x.route.matchType} ` +
          `trust=${cls.cls} sender-domain=${domainOf(p.from)} not live: logged, not delivered`);
        count(st, now, `not-live:${x.live}`);
      }
      list = list.filter(live);
      alerts = alerts.filter(live);
    }
    await this.sendAlerts(alerts, p, folder, item.uid, key);
    const pending = list.filter((x) => st.delivered[`${key}|${x.route.agentAddress}`] === undefined);
    const deliverNow = pending.filter((x) => !this.onHold(x.route));
    for (const x of pending.filter((y) => this.onHold(y.route))) {
      if (st.held.filter((h) => h.target.agentAddress === x.route.agentAddress).length >= HELD_MAX_PER_AGENT) {
        count(st, now, `held-dropped:${x.route.agentName}`);
        this.d.log(`${this.prefix()}: ALARM ${where} not recorded for ${x.route.agentName}: ${HELD_MAX_PER_AGENT} held mails already (it stays in the mailbox)`);
        continue;
      }
      if (!st.held.some((h) => h.key === `${key}|${x.route.agentAddress}`)) {
        const rec: HeldRecord = {
          key: `${key}|${x.route.agentAddress}`, folder, uidValidity: info.uidValidity, uid: item.uid, messageId: p.messageId,
          alias: x.alias, target: x.route, heldAt: now.toISOString(), attempts: 0, spam,
        };
        st.held.push(rec);
        count(st, now, `held:${x.route.agentName}`);
        this.d.log(`${this.prefix()}: ${where} held for ${x.route.agentName} (on the hold list)`);
      }
    }
    if (deliverNow.length === 0) return 'done';
    for (const alias of new Set(deliverNow.map((x) => x.alias))) {
      if (!this.urgentByRule(alias, p, cls.via !== undefined, key)) continue;
      for (const x of deliverNow) if (x.alias === alias) x.route = { ...x.route, urgent: true };
    }

    return this.deliverMail(item, p, cls, folder, info.uidValidity, deliverNow, { group, spam, aliasLabel, header: t.hits[0]?.header ?? 'default', key });
  }

  /**
   * Bounce and complaint notices (spec 3.4.2): headers only, one per alert agent and mail (its own delivery key),
   * never the report's subject or body. A held agent gets none (counted). Information only: a notice that fails never
   * holds the cursor or the mail (counted as alert-failed); it is sent again only if the mail itself is retried.
   */
  private async sendAlerts(alerts: Target[], p: ParsedHeaders, folder: string, uid: number, key: string): Promise<void> {
    const { st, mb } = this.d;
    if (alerts.length === 0 || !p.report) return;
    const domain = (s: string) => s.toLowerCase().replace(/[^a-z0-9.-]/g, '').slice(0, 253);
    const failedDomains = [...new Set(p.headers.filter((h) => h.name === 'x-failed-recipients')
      .flatMap((h) => [...h.value.matchAll(/@([^\s,;<>"]+)/g)].map((m) => domain(m[1]))).filter(Boolean))].slice(0, 10);
    for (const x of alerts) {
      const k = `${key}|alert:${x.route.agentAddress}`;
      if (st.delivered[k] !== undefined) continue;
      if (this.onHold(x.route)) {
        count(st, this.d.now(), `alert-held:${x.route.agentName}`);
        this.d.log(`${this.prefix()}: ${folder} UID ${uid} ${p.report} alert not sent to ${x.route.agentName} (on the hold list)`);
        continue;
      }
      if (this.d.shadow) {
        this.d.log(`${this.prefix()}: ${folder} UID=${uid} alert=${p.report} agent=${x.route.agentName} alias=${x.alias || 'default'}`);
      } else {
        const a: ReportAlert = {
          kind: p.report, tenant: mb.tenant, mailbox: mb.name, folder, uid, alias: x.alias,
          reporterDomain: domain(domainOf(p.from)) || '?', failedDomains,
        };
        try {
          await this.d.alert(a, x.route);
          this.d.log(`${this.prefix()}: ${folder} UID ${uid} ${p.report} alert -> ${x.route.agentName}`);
        } catch (err) {
          count(st, this.d.now(), 'alert-failed');
          this.d.log(`${this.prefix()}: ${folder} UID ${uid} ${p.report} alert -> ${x.route.agentName} failed: ${errLine(err)}`);
          continue;
        }
      }
      st.delivered[k] = this.d.now().getTime();
      count(st, this.d.now(), `alert:${p.report}`);
      this.d.save();
    }
  }

  /** Read the body once, deliver to each agent, record each success. */
  private async deliverMail(
    item: HeaderItem, p: ParsedHeaders, cls: Classification, folder: string, uidValidity: number,
    targets: Array<{ alias: string; route: RouteResult }>,
    meta: { group: string; spam: boolean; aliasLabel: string; header: string; key: string },
  ): Promise<Outcome> {
    const { mb, st } = this.d;
    const stageDir = this.d.shadow ? null : path.join(this.d.stageRoot, randomUUID());
    try {
      // A body read that never finishes (a server that stalls or drops the connection, or a mail that brings the
      // process down) would hold its group for good. The attempt is counted and saved before the read and cleared
      // when it ends: after max_body_timeouts unfinished reads the mail goes out with its headers only, marked, and the
      // cursor moves on (it stays in the mailbox)
      const tk = `${folder}|${uidValidity}|${item.uid}`;
      const unfinished = st.bodyTimeouts[tk] ?? 0;
      const bodyTimedOut = unfinished >= mb.limits.maxBodyTimeouts;
      const headersOnly = item.size > mb.limits.maxFetchBytes || bodyTimedOut;
      let body: Body = { textBody: null, htmlBody: null, attachments: [] };
      if (!headersOnly) {
        st.bodyTimeouts[tk] = unfinished + 1;
        this.d.save();
        try {
          count(st, this.d.now(), 'imap-bytes', Math.min(item.size, mb.limits.maxFetchBytes));
          const stream = await this.d.client.download(item.uid, mb.limits.maxFetchBytes);
          if (!stream) {
            this.d.log(`${this.prefix()}: ${folder} UID ${item.uid} is gone from the mailbox; skipped`);
            return 'done';
          }
          // full_body_senders: only an authenticated (aligned) sender keeps its whole body; trust is unchanged
          const fullBody = cls.via !== undefined && mb.fullBodySenders.some((s) => senderMatches(p.from, s));
          body = await readBody(stream, stageDir, fullBody ? { ...mb.limits, maxBodyChars: Number.MAX_SAFE_INTEGER } : mb.limits, this.d.bodyTimeoutMs ?? BODY_TIMEOUT_MS);
          delete st.bodyTimeouts[tk];
          this.d.save();
        } catch (err) {
          // The connection's trouble (backoff) or the mail's own (a parser error: retried like a failed delivery);
          // either way the read did not finish and stays counted, so the mail goes out headers only, never lost
          count(st, this.d.now(), 'body-timeout');
          this.d.log(`${this.prefix()}: ${folder} UID ${item.uid} body read did not finish (${st.bodyTimeouts[tk]}/${mb.limits.maxBodyTimeouts}): ${errLine(err)}`);
          this.d.save();
          throw err;
        }
      } else if (bodyTimedOut) {
        count(st, this.d.now(), 'body-timeout-headers-only');
        this.d.log(`${this.prefix()}: ${folder} UID ${item.uid} body read did not finish on ${unfinished} polls: delivered with its headers only`);
      }
      const base: Omit<InboundEmail, 'alias'> = {
        transport: 'imap', tenant: mb.tenant, mailbox: mb.name, folder, uid: item.uid,
        from: p.from, fromName: p.fromName, to: p.to, cc: p.cc, subject: p.subject,
        messageId: p.messageId, inReplyTo: p.inReplyTo, references: p.references,
        textBody: body.textBody, htmlBody: body.htmlBody, attachments: body.attachments,
        auth: { ...cls.auth, via: cls.via, authservId: mb.authservId },
        trust: cls.cls, trustReason: cls.reason, spamScore: null,
        spamFolder: meta.spam || undefined, headersOnly: headersOnly || undefined, bodyTimedOut: bodyTimedOut || undefined,
        truncated: headersOnly || body.truncated || undefined,
      };

      if (this.d.shadow) {
        // One line per mail; no subject, no body, no outside address
        // One line per mail and target (spec 3.10); no subject, no body, no outside address
        for (const x of targets) {
          this.d.log(`${this.prefix()}: ${folder} group=${meta.group} UID=${item.uid} alias=${x.alias || 'default'} via=${meta.header} agent=${x.route.agentName} ` +
            `rule=${x.route.matchType}${x.route.copy ? ' copy' : ''} held=no trust=${cls.cls} sender-domain=${domainOf(p.from)} authserv-ids=[${cls.seenIds.join(',')}] ` +
            `size=${item.size} attachments=${body.attachments.length}` +
            `${p.report ? ` report=${p.report}` : ''}${meta.spam ? ' spam-folder' : ''}${headersOnly ? ' headers-only' : ''}`);
        }
        for (const x of targets) st.delivered[`${meta.key}|${x.route.agentAddress}`] = this.d.now().getTime();
        this.d.save();
        return 'done';
      }

      let failed = 0;
      let delivered = 0;
      for (const x of targets) {
        try {
          await this.d.deliver({ ...base, alias: x.alias, copy: x.route.copy }, x.route);
          st.delivered[`${meta.key}|${x.route.agentAddress}`] = this.d.now().getTime();
          delivered++;
          count(st, this.d.now(), `delivered:${x.alias || 'default'}:${cls.cls}`);
          if (x.route.copy) count(st, this.d.now(), `copy:${x.alias || 'default'}`);
          this.d.log(`${this.prefix()}: ${folder} UID ${item.uid} -> ${x.route.agentName} (${x.route.matchType}, ${cls.cls})`);
          this.d.save();
        } catch (err) {
          failed++;
          this.d.log(`${this.prefix()}: ${folder} UID ${item.uid} -> ${x.route.agentName} failed: ${errLine(err)}`);
        }
      }
      // For the postmaster digest, once per mail and poll that delivered: the sender domain (never the address), and
      // bounces and complaints (a mail retried for another target is counted again)
      if (delivered > 0) {
        count(st, this.d.now(), `sender:${domainOf(p.from)}`);
        if (p.report) count(st, this.d.now(), `report:${p.report}:${meta.aliasLabel || 'default'}`);
      }
      return failed > 0 ? 'retry' : 'done';
    } finally {
      if (stageDir) await fs.promises.rm(stageDir, { recursive: true, force: true });
    }
  }

  /** Deliver held mail whose agent is no longer on the hold list. */
  private async replayHeld(folder: string, info: FolderInfo): Promise<void> {
    const { st, mb } = this.d;
    const due = st.held.filter((h) => h.folder === folder && !this.onHold(h.target)).sort((a, b) => a.uid - b.uid).slice(0, REPLAY_PER_POLL);
    for (const rec of due) {
      const drop = (why: string) => {
        st.held = st.held.filter((h) => h !== rec);
        this.d.log(`${this.prefix()}: held ${folder} UID ${rec.uid} for ${rec.target.agentName}: ${why}`);
        this.d.save();
      };
      if (st.delivered[rec.key] !== undefined) { drop('already delivered'); continue; }
      let uid: number | undefined = rec.uidValidity === info.uidValidity ? rec.uid : undefined;
      // After a UIDVALIDITY change: the lowest UID with that Message-ID (a sender chooses its Message-ID)
      if (uid === undefined && rec.messageId) {
        const found = await this.d.client.searchMessageId(rec.messageId);
        if (found.length > 0) uid = Math.min(...found);
      }
      let outcome: Outcome;
      let item: HeaderItem | undefined;
      let p: ParsedHeaders | null = null;
      try {
        [item] = uid === undefined ? [] : await this.d.client.fetchHeaders([uid], mb.limits.maxHeaderBytes);
        p = item?.header ? await parseHeaders(item.header) : null;
        // SEARCH HEADER matches a substring: it must be the same Message-ID (and, by UID, the same mail)
        if (!item || !p || (rec.messageId && p.messageId !== rec.messageId)) { drop('no longer in the mailbox; dropped'); count(st, this.d.now(), 'held-gone'); continue; }
        const cls = classifySender(p.from, p.headers, { allowlist: [...this.d.operatorEmails, ...mb.operatorSenders], authservId: mb.authservId });
        outcome = await this.deliverMail(item, p, cls, folder, info.uidValidity, [{ alias: rec.alias, route: rec.target }],
          { group: 'held', spam: rec.spam, aliasLabel: rec.alias, header: 'held', key: rec.key.slice(0, rec.key.length - rec.target.agentAddress.length - 1) });
      } catch (err) {
        if (this.connectionTrouble(err)) throw err;
        this.d.log(`${this.prefix()}: held ${folder} UID ${rec.uid} could not be read: ${errLine(err)}`);
        outcome = 'retry';
      }
      if (outcome === 'done') { drop('delivered after the hold'); continue; }
      rec.attempts++;
      if (rec.attempts >= mb.limits.maxSendRetries) {
        this.deadLetter(folder, rec.uid, rec.messageId, `held mail: delivery failed ${rec.attempts} times`, 'held');
        drop('dead-lettered');
        continue;
      }
      this.d.save();
    }
  }
}
