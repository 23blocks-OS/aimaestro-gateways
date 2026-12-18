import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { testConfig } from './helpers.js';
import { mailStats } from '../mail-stats.js';
import { emptyMailbox, emptyCursor, count } from '../imap-state.js';
import type { ImapStatus } from '../imap-service.js';

const routing = {
  routes: { 'sales@acme.example': { agent: 'acme-sales' }, 'quotes@acme.example': { agent: 'acme-sales' } },
  defaults: { acme: { agent: 'acme-desk' } },
  imap: {
    schedules: { five: { every: '5m' } },
    mailboxes: {
      'acme-desk': {
        tenant: 'acme', host: 'imap.acme.example', credential: 'c', authserv_id: 'mx.acme.example', max_sends_per_day: 1800,
        smtp: { host: 'smtp.acme.example' },
        groups: { all: { schedule: 'five', default: true, aliases: ['sales@acme.example', 'quotes@acme.example'] } },
        live_aliases: [
          { alias: 'sales@acme.example', from_uid: 100 },
          { alias: 'quotes@acme.example', from_uid: 5 },
          { alias: 'default', from_uid: 300 },
        ],
      },
    },
    outbound: { send_as: { 'sales@acme.example': { mailbox: 'acme-desk', agents: ['acme-sales'] } } },
  },
};

describe('/api/stats per mailbox (G6 b, G12, G14)', () => {
  it('trial, quarantine and spam counts per alias, live_aliases states, and the last 24 hours of sends and reads', () => {
    const config = testConfig(routing);
    const now = Date.parse('2026-12-17T12:00:00Z');
    const at = (h: number) => new Date(now - h * 3600_000);
    const st = emptyMailbox();
    st.cursors['INBOX#all'] = { ...emptyCursor(), uidValidity: 9, lastUid: 120 };
    st.liveAccepted = ['INBOX|sales@acme.example|100|9', 'INBOX|quotes@acme.example|5|8'];
    st.liveRefused = ['INBOX|quotes@acme.example|5|9'];
    count(st, at(1), 'not-live:quotes@acme.example', 3);
    count(st, at(2), 'not-live:default');
    count(st, at(30), 'not-live:quotes@acme.example', 50); // older than 24 hours
    count(st, at(1), 'spoofed:sales@acme.example,quotes@acme.example');
    count(st, at(1), 'spam:none:outside.example', 2);
    count(st, at(1), 'spam:sales@acme.example:outside.example');
    count(st, at(1), 'imap-bytes', 1000);
    count(st, at(3), 'imap-bytes', 500);
    count(st, at(1), 'delivered:sales@acme.example:external', 4);
    fs.mkdirSync(config.stateDir, { recursive: true });
    fs.writeFileSync(path.join(config.stateDir, 'sent-ledger.jsonl'), [
      { time: at(25).toISOString(), alias: 'sales@acme.example', recipientDomain: 'outside.example', transport: 'smtp', status: 'sent', mailbox: 'acme-desk', recipients: 9 },
      { time: at(2).toISOString(), alias: 'sales@acme.example', recipientDomain: 'outside.example', transport: 'smtp', status: 'sent', mailbox: 'acme-desk', recipients: 3, sentCopy: 'appended' },
      { time: at(1).toISOString(), alias: 'sales@acme.example', recipientDomain: 'outside.example', transport: 'smtp', status: 'failed', mailbox: 'acme-desk' },
      // Before 0.2.18: no mailbox and no count; send_as says the mailbox, one recipient
      { time: at(1).toISOString(), alias: 'sales@acme.example', recipientDomain: 'outside.example', transport: 'smtp', status: 'partial' },
      { time: at(1).toISOString(), alias: 'billing@acme-mail.example', recipientDomain: 'outside.example', transport: 'mandrill', status: 'sent' },
    ].map((e) => JSON.stringify(e) + '\n').join(''));
    const imap = { mode: 'live', stateError: false, deliveryFailing: null, startedAt: now, mailboxes: [{ cfg: config.routing.imap!.mailboxes[0], st, stopped: null, loginPausedUntil: null, backoffUntil: null }] } as unknown as ImapStatus;

    const s = mailStats(config, imap, now)['acme-desk'];
    assert.deepStrictEqual(s.last24h, { mailsSent: 2, recipientsSent: 4, imapBytesRead: 1500 });
    assert.strictEqual(s.maxSendsPerDay, 1800);
    assert.deepStrictEqual(s.trial, { 'quotes@acme.example': 3, default: 1 });
    assert.deepStrictEqual(s.quarantined, { 'sales@acme.example': 1, 'quotes@acme.example': 1 });
    assert.deepStrictEqual(s.spamFolder, { default: 2, 'sales@acme.example': 1 });
    assert.deepStrictEqual(s.liveAliases.map((l) => [l.alias, l.state]), [
      ['sales@acme.example', 'accepted'],
      // Taken under the old UIDVALIDITY, refused under the current one
      ['quotes@acme.example', 'refused'],
      ['default', 'waiting'],
    ]);
    assert.deepStrictEqual(s.recentSends.map((r) => [r.status, r.sentCopy]), [['sent', 'appended'], ['failed', null], ['partial', null]]);
    assert.ok(!JSON.stringify(s).includes('outside.example'), 'no recipient or sender domain');
  });

  it('a mailbox with no state yet: zeros and every live entry waiting', () => {
    const config = testConfig(routing);
    const s = mailStats(config, null, Date.now())['acme-desk'];
    assert.deepStrictEqual(s.last24h, { mailsSent: 0, recipientsSent: 0, imapBytesRead: 0 });
    assert.ok(s.liveAliases.every((l) => l.state === 'waiting'));
  });
});
