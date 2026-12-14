/** In-memory fakes for the IMAP engine and service tests. */

import { Readable } from 'node:stream';
import type { MailboxClient, FolderInfo, HeaderItem } from '../imap-client.js';
import type { FakeFolder } from './fake-imap.js';
import { parseRouting, type ImapConfig } from '../mail-config.js';
import { MailboxPoll, type Due, type EngineDeps } from '../imap-engine.js';
import { StateStore } from '../imap-state.js';
import type { InboundEmail } from '../inbound-email.js';
import type { RouteResult } from '../router.js';
import type { ReportAlert } from '../deliver.js';
import { tmpDir } from './helpers.js';
import fs from 'node:fs';

export const AUTHSERV = 'mx.example.com';
export const AR_PASS = `${AUTHSERV}; dmarc=pass header.from=acme.example; dkim=pass header.d=acme.example; spf=pass smtp.mailfrom=bounce@acme.example`;
export const AR_FAIL = `${AUTHSERV}; dmarc=fail header.from=acme.example; dkim=fail header.d=acme.example; spf=fail smtp.mailfrom=bounce@acme.example`;

/** The mailbox, in memory; records what was asked of it. */
export class FakeMailbox implements MailboxClient {
  opened: string[] = [];
  downloads: number[] = [];
  connects = 0;
  closes = 0;
  connectError: Error | null = null;
  private folder: FakeFolder | null = null;

  constructor(public folders: Record<string, FakeFolder>) {}

  async connect() { this.connects++; if (this.connectError) throw this.connectError; }
  async openFolder(name: string): Promise<FolderInfo> {
    const f = this.folders[name];
    if (!f) throw new Error(`no folder ${name}`);
    this.opened.push(name);
    this.folder = f;
    return { uidValidity: f.uidValidity, uidNext: f.uidNext ?? Math.max(0, ...f.messages.map((m) => m.uid)) + 1 };
  }
  async specialUse(flag: string) { return Object.entries(this.folders).find(([, f]) => f.specialUse === flag)?.[0] ?? null; }
  async uidsAfter(since: number, limit: number) {
    return this.folder!.messages.map((m) => m.uid).filter((u) => u > since).sort((a, b) => a - b).slice(0, limit);
  }
  async fetchHeaders(uids: number[], maxHeaderBytes: number): Promise<HeaderItem[]> {
    return this.folder!.messages.filter((m) => uids.includes(m.uid)).map((m) => {
      const end = m.raw.indexOf('\r\n\r\n');
      const h = end >= 0 ? m.raw.subarray(0, end + 4) : m.raw;
      return { uid: m.uid, size: m.raw.length, header: h.length <= maxHeaderBytes ? h : null };
    });
  }
  async searchMessageId(id: string) {
    // As a real server: SEARCH HEADER is a substring match on the header value
    return this.folder!.messages.filter((m) => /^Message-ID:(.*)$/im.exec(m.raw.toString())?.[1].includes(id)).map((m) => m.uid);
  }
  /** UIDs whose download fails (a server NO, an unreadable message) */
  failDownload = new Set<number>();
  async download(uid: number, maxBytes: number) {
    this.downloads.push(uid);
    if (this.failDownload.has(uid)) throw new Error('NO [UNAVAILABLE] message cannot be fetched');
    const m = this.folder!.messages.find((x) => x.uid === uid);
    return m ? Readable.from([m.raw.subarray(0, maxBytes)]) : null;
  }
  /** Set to false to act as a dropped connection */
  connected = true;
  alive() { return this.connected; }
  async close() { this.closes++; }
}

/** Acme: one mailbox, three groups, copies, a sender rule, a held agent, alerts. */
const ALL_ALIASES = ['support@acme.example', 'sales@acme.example', 'quotes@acme.example', 'security@acme.example', 'dev@acme.example', 'jobs@acme.example', 'default'];

/** live_aliases: default every alias and the default group live from UID 0 in INBOX and Junk */
export function acmeRouting(over: { spamMode?: string; hold?: string[]; limits?: Record<string, number>; defaultAgent?: string; live?: unknown[] } = {}): any {
  const live = over.live ?? ALL_ALIASES.flatMap((alias) => [{ alias, from_uid: 0 }, { alias, from_uid: 0, folder: 'Junk' }]);
  return {
    routes: {
      'sales@acme.example': { agent: 'acme-sales' },
      'quotes@acme.example': { agent: 'acme-sales' },
      'support@acme.example': { agent: 'acme-support', urgent: true },
      'security@acme.example': { agents: ['acme-security', 'acme-counsel'] },
      'dev@acme.example': { agent: 'acme-dev', from_rules: [{ from: 'noreply@ci.example', agent: 'acme-ci' }] },
      'jobs@acme.example': { agent: 'acme-away' },
    },
    defaults: { acme: { agent: 'acme-desk' } },
    imap: {
      timezone: 'UTC',
      schedules: { every5: { every: '5m' } },
      hold: over.hold ?? ['acme-away'],
      mailboxes: {
        'acme-desk': {
          tenant: 'acme', host: 'imap.example.com', credential: 'acme-desk', authserv_id: AUTHSERV,
          spam: { mode: over.spamMode ?? 'ignore', every: '5m' },
          alerts: { bounce: ['acme-ops'], complaint: ['acme-ops', 'acme-counsel'] },
          ...(over.defaultAgent ? { default_agent: over.defaultAgent } : {}),
          ...(over.limits ?? {}),
          live_aliases: live,
          groups: {
            support: { schedule: 'every5', aliases: ['support@acme.example'] },
            sales: { schedule: 'every5', aliases: ['sales@acme.example', 'quotes@acme.example'] },
            rest: { schedule: 'every5', default: true, aliases: ['security@acme.example', 'dev@acme.example', 'jobs@acme.example'] },
          },
        },
      },
    },
  };
}

export interface Delivery { email: InboundEmail; target: RouteResult }

export function engineHarness(routing: any, folders: Record<string, FakeFolder>, opts: { shadow?: boolean; dir?: string; now?: () => Date } = {}) {
  const dir = opts.dir ?? tmpDir('imap-engine-');
  const parsed = parseRouting(routing);
  const imap = parsed.imap as ImapConfig;
  if (imap.error || Object.keys(imap.mailboxErrors).length) throw new Error(JSON.stringify(imap));
  const client = new FakeMailbox(folders);
  const deliveries: Delivery[] = [];
  const alerts: Array<{ alert: ReportAlert; target: RouteResult }> = [];
  const logs: string[] = [];
  const failFor = new Set<string>();
  let store = new StateStore(dir);
  const stageRoot = `${dir}/tmp`;
  const h = {
    dir, client, deliveries, alerts, logs, failFor, imap, routes: parsed.routes, stageRoot,
    get store() { return store; },
    get st() { return store.mailbox('acme-desk'); },
    /** A new process: state read back from disk */
    restart() { store = new StateStore(dir); },
    async poll(due: Due = { groups: ['support', 'sales', 'rest'], spam: true }, extra: Partial<EngineDeps> = {}) {
      const deps: EngineDeps = {
        mb: imap.mailboxes[0], imap, routes: parsed.routes, defaults: parsed.defaults,
        addressOf: (a) => `${a}@acme.aimaestro.local`,
        client, st: store.mailbox('acme-desk'), save: () => store.save(),
        resolve: async (alias, from, _tenant, authenticated) => {
          const { resolveImapAgents } = await import('../router.js');
          const { testConfig } = await import('./helpers.js');
          return resolveImapAgents(alias, from, 'acme', testConfig(routing), authenticated);
        },
        deliver: async (email, target) => {
          if (failFor.has(target.agentName) || failFor.has('*')) throw new Error('AMP route failed (500)');
          // what the shared delivery would see: staged files must exist now
          for (const a of email.attachments) if (a.stagedPath) a.content = fs.readFileSync(a.stagedPath);
          deliveries.push({ email, target });
        },
        alert: async (alert, target) => {
          if (failFor.has(target.agentName) || failFor.has('*')) throw new Error('AMP route failed (500)');
          alerts.push({ alert, target });
        },
        shadow: opts.shadow ?? false,
        stageRoot,
        firstRunAllowed: true,
        liveOnly: !opts.shadow,
        operatorEmails: ['boss@acme.example'],
        now: opts.now ?? (() => new Date('2026-12-14T15:00:00Z')),
        log: (l) => logs.push(l),
        ...extra,
      };
      await new MailboxPoll(deps).run(due, imap.schedules);
    },
    to: () => deliveries.map((d) => `${d.target.agentName}<-${d.email.uid}`),
  };
  return h;
}
