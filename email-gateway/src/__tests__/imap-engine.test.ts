import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { rawMail, type FakeFolder } from './fake-imap.js';
import { engineHarness, acmeRouting, AR_PASS, AR_FAIL, AUTHSERV } from './imap-fakes.js';
import { idHash, REPLAY_PER_POLL, HELD_MAX_PER_AGENT } from '../imap-engine.js';

const m = (uid: number, o: Parameters<typeof rawMail>[0] = {}) => ({ uid, raw: rawMail({ messageId: `<m${uid}@outside.example>`, ...o }) });
const inbox = (messages: { uid: number; raw: Buffer }[], uidValidity = 7): Record<string, FakeFolder> => ({ INBOX: { uidValidity, messages } });

/** Start with an empty mailbox (first run), then add mail and poll again. */
async function afterFirstRun(routing = acmeRouting(), folders = inbox([])) {
  const h = engineHarness(routing, folders);
  await h.poll();
  return h;
}

describe('IMAP engine: cursors', () => {
  it('first run sets every group cursor to the newest UID and announces nothing old', async () => {
    const h = engineHarness(acmeRouting(), inbox([m(1), m(2, { to: 'support@acme.example' })]));
    await h.poll();
    assert.deepStrictEqual(h.deliveries, []);
    for (const g of ['support', 'sales', 'rest']) assert.strictEqual(h.st.cursors[`INBOX#${g}`].lastUid, 2);
    h.client.folders.INBOX.messages.push(m(3));
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-sales<-3']);
  });

  it('the cursor survives a restart: no repeat, no loss', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1), m(2));
    h.failFor.add('acme-sales');
    h.client.folders.INBOX.messages[1] = m(2, { to: 'support@acme.example' });
    await h.poll();
    // support (UID 2) delivered; sales (UID 1) failed and is held below the cursor
    assert.deepStrictEqual(h.to(), ['acme-support<-2']);
    h.restart();
    h.failFor.clear();
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-support<-2', 'acme-sales<-1']);
    h.restart();
    await h.poll();
    assert.strictEqual(h.deliveries.length, 2);
  });

  it('counts the bytes it reads from the mailbox, headers and bodies (G14)', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1));
    await h.poll();
    const read = Object.values(h.st.counters).reduce((n, c) => n + (c['imap-bytes'] ?? 0), 0);
    const raw = h.client.folders.INBOX.messages[0].raw;
    // The header block once per group (each group's header fetch: support, sales, rest) and the whole mail once
    assert.strictEqual(read, 3 * (raw.indexOf('\r\n\r\n') + 4) + raw.length);
  });

  it('UIDVALIDITY changed: no replay, new mail still delivered, the Message-ID dedupe holds', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1));
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-sales<-1']);
    // The folder is rebuilt: same mail under new UIDs and a new UIDVALIDITY
    h.client.folders.INBOX = { uidValidity: 99, messages: [{ ...m(1), uid: 50 }] };
    await h.poll();
    assert.match(h.logs.join('\n'), /UIDVALIDITY CHANGED \(7 -> 99\)/);
    assert.strictEqual(h.deliveries.length, 1);
    h.client.folders.INBOX.messages.push({ ...m(1), uid: 51 }, m(52));
    await h.poll(undefined, { liveOnly: false }); // live entries after a renumbering: tested in 'review fixes'
    assert.deepStrictEqual(h.to(), ['acme-sales<-1', 'acme-sales<-52']);
  });

  it('a failed delivery stops the batch, retries next poll, dead-letters after max_send_retries', async () => {
    const h = await afterFirstRun(acmeRouting({ limits: { max_send_retries: 3 } }));
    h.client.folders.INBOX.messages.push(m(1), m(2, { to: 'quotes@acme.example' }), m(3));
    // AI Maestro refuses mail 2 only
    const failing = { deliver: async (email: any, target: any) => { if (email.uid === 2) throw new Error('500'); h.deliveries.push({ email, target }); } };
    await h.poll({ groups: ['sales'], spam: false }, failing);
    assert.deepStrictEqual(h.to(), ['acme-sales<-1']);
    assert.strictEqual(h.st.cursors['INBOX#sales'].lastUid, 1);
    assert.strictEqual(h.st.cursors['INBOX#sales'].retries['2'], 1);
    await h.poll({ groups: ['sales'], spam: false }, failing);
    assert.strictEqual(h.st.cursors['INBOX#sales'].lastUid, 1);
    await h.poll({ groups: ['sales'], spam: false }, failing);
    // Third failure: dead letter, cursor moves on, mail 3 delivered in the same poll
    assert.deepStrictEqual(h.to(), ['acme-sales<-1', 'acme-sales<-3']);
    assert.strictEqual(h.st.deadLetters.length, 1);
    assert.deepStrictEqual([h.st.deadLetters[0].uid, h.st.deadLetters[0].messageIdHash], [2, idHash('<m2@outside.example>')]);
    assert.ok(!JSON.stringify(h.st).includes('m2@outside.example') && !h.logs.join('\n').includes('m2@outside.example'));
    assert.match(h.logs.join('\n'), /DEAD-LETTER INBOX UID 2 Message-ID hash [0-9a-f]{12}: delivery failed 3 times/);
  });

  it('negative control for retry-not-loss: the cursor never passes a failed mail before the limit', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1));
    h.failFor.add('acme-sales');
    for (let i = 0; i < 4; i++) await h.poll();
    assert.strictEqual(h.st.cursors['INBOX#sales'].lastUid, 0);
    assert.deepStrictEqual(h.st.deadLetters, []);
  });

  it('a mail with no Message-ID is deduped by mailbox, folder, UIDVALIDITY and UID', async () => {
    const h = await afterFirstRun();
    const noId = { uid: 1, raw: Buffer.from(m(1).raw.toString().replace(/^Message-ID:.*\r\n/m, '')) };
    h.client.folders.INBOX.messages.push(noId);
    await h.poll();
    for (const c of Object.values(h.st.cursors)) c.lastUid = 0;
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-sales<-1']);
    assert.ok('uid-acme-desk-INBOX-7-1|acme-sales@acme.aimaestro.local' in h.st.delivered);
  });

  it('live mode, no state at all: the first run is refused (no silent skip) unless allowed or seeded', async () => {
    const { FirstRunRefused } = await import('../imap-engine.js');
    const h = engineHarness(acmeRouting(), inbox([m(1)]));
    await assert.rejects(h.poll(undefined, { firstRunAllowed: false }), FirstRunRefused);
    assert.deepStrictEqual(h.st.cursors, {});
    assert.deepStrictEqual(h.deliveries, []);
    // Seeded: not a first run, so it goes ahead
    await h.poll(undefined, { firstRunAllowed: false, seed: () => ({ uidValidity: 7, lastUid: 0 }) });
    assert.deepStrictEqual(h.to(), ['acme-sales<-1']);
    // A mailbox that has state may still add a new cursor (a new group) the first-run way
    delete h.st.cursors['INBOX#rest'];
    h.client.folders.INBOX.messages.push(m(2, { to: 'nobody@outside.example' }));
    await h.poll(undefined, { firstRunAllowed: false });
    assert.strictEqual(h.st.cursors['INBOX#rest'].lastUid, 2);
  });

  it('IMAP_SEED_FILE: a new cursor starts at the seed when UIDVALIDITY matches, else first run', async () => {
    const h = engineHarness(acmeRouting(), inbox([m(1), m(2), m(3)]));
    await h.poll(undefined, { seed: () => ({ uidValidity: 7, lastUid: 1 }), liveOnly: false });
    assert.deepStrictEqual(h.to(), ['acme-sales<-2', 'acme-sales<-3']);
    const g = engineHarness(acmeRouting(), inbox([m(1), m(2), m(3)]));
    await g.poll(undefined, { seed: () => ({ uidValidity: 6, lastUid: 1 }) });
    assert.deepStrictEqual(g.deliveries, []);
    assert.match(g.logs.join('\n'), /does not match/);
  });
});

describe('IMAP engine: groups and routing', () => {
  it('a group delivers only its aliases; other groups leave it alone', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1, { to: 'support@acme.example' }), m(2, { to: 'sales@acme.example' }));
    await h.poll({ groups: ['support'], spam: false });
    assert.deepStrictEqual(h.to(), ['acme-support<-1']);
    assert.strictEqual(h.st.cursors['INBOX#sales'].lastUid, 0);
    await h.poll({ groups: ['sales'], spam: false });
    assert.deepStrictEqual(h.to(), ['acme-support<-1', 'acme-sales<-2']);
  });

  it('the default group takes unmatched mail (Bcc) to the tenant default, and Delivered-To matches an alias', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(
      m(1, { to: 'someone@outside.example' }),
      m(2, { to: 'someone@outside.example', extra: ['Delivered-To: quotes@acme.example'] }),
    );
    await h.poll();
    assert.deepStrictEqual(h.to().sort(), ['acme-desk<-1', 'acme-sales<-2']);
  });

  it('a mailbox default_agent takes unmatched mail instead of the tenant default', async () => {
    const h = await afterFirstRun(acmeRouting({ defaultAgent: 'acme-frontdesk' }));
    h.client.folders.INBOX.messages.push(m(1, { to: 'someone@outside.example' }));
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-frontdesk<-1']);
  });

  it('aliases match exactly: never a substring, never a display name', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(
      m(1, { to: 'presales@acme.example' }),
      m(2, { to: 'sales@acme.example.evil' }),
      m(3, { to: '"sales@acme.example" <attacker@evil.example>' }),
      m(4, { to: 'SALES@Acme.Example' }),
    );
    await h.poll();
    assert.deepStrictEqual(h.to().sort(), ['acme-desk<-1', 'acme-desk<-2', 'acme-desk<-3', 'acme-sales<-4']);
  });

  it('one alias copied to two agents; two aliases of two agents; never twice to one agent', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(
      m(1, { to: 'security@acme.example' }),
      m(2, { to: 'sales@acme.example', cc: 'quotes@acme.example, support@acme.example' }),
    );
    await h.poll();
    assert.deepStrictEqual(h.to().sort(), ['acme-counsel<-1', 'acme-sales<-2', 'acme-security<-1', 'acme-support<-2'].sort());
    // A replay of mail 2 (cursor moved back) reaches nobody again
    for (const c of Object.values(h.st.cursors)) c.lastUid = 0;
    await h.poll();
    assert.strictEqual(h.deliveries.length, 4);
    assert.match(String(h.deliveries.find((d) => d.target.agentName === 'acme-sales')!.email.alias), /^sales@acme.example$/);
    // The second agent of a route gets it marked as a copy
    const sec = h.deliveries.filter((d) => d.email.uid === 1).map((d) => [d.target.agentName, d.email.copy]);
    assert.deepStrictEqual(sec, [['acme-security', undefined], ['acme-counsel', true]]);
  });

  it('a sender rule sends an authenticated sender to another agent than the alias owner', async () => {
    const h = await afterFirstRun();
    const ci = [`${AUTHSERV}; dkim=pass header.d=ci.example`];
    h.client.folders.INBOX.messages.push(
      m(1, { to: 'dev@acme.example', from: 'noreply@ci.example', ar: ci }),
      m(2, { to: 'dev@acme.example', from: 'noreply@ci.example.evil', ar: [`${AUTHSERV}; dkim=pass header.d=ci.example.evil`] }),
    );
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-ci<-1', 'acme-dev<-2']);
  });

  it('a sender rule never applies to an unauthenticated sender: the normal agent gets it, logged', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(
      m(1, { to: 'dev@acme.example', from: 'noreply@ci.example' }),
      m(2, { to: 'dev@acme.example', from: 'noreply@ci.example', ar: [`${AUTHSERV}; dkim=pass header.d=other.example`] }),
      m(3, { to: 'dev@acme.example', from: 'noreply@ci.example', ar: [`evil.example; dkim=pass header.d=ci.example`] }),
    );
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-dev<-1', 'acme-dev<-2', 'acme-dev<-3']);
    assert.match(h.logs.join('\n'), /sender rule of dev@acme.example not applied: sender \(domain ci.example\) not authenticated/);
  });

  it('urgent aliases are delivered with urgent set (priority high)', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1, { to: 'support@acme.example' }));
    await h.poll();
    assert.strictEqual(h.deliveries[0].target.urgent, true);
  });

  it('a bounce or a complaint also goes to the alert agents', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(
      m(1, { to: 'sales@acme.example', from: 'mailer-daemon@mx.example.com', subject: 'CANARY-SUBJ', body: 'CANARY-BODY',
        extra: ['Content-Type: multipart/report; report-type=delivery-status; boundary=x', 'X-Failed-Recipients: CANARY <someone@gone.example>, other@GONE.example'] }),
      m(2, { to: 'sales@acme.example', from: 'fbl@isp.example', extra: ['Content-Type: multipart/report; report-type=feedback-report; boundary=x'] }),
      m(3, { to: 'sales@acme.example' }),
    );
    await h.poll();
    // The mail itself goes only where routing sends it
    assert.deepStrictEqual(h.to(), ['acme-sales<-1', 'acme-sales<-2', 'acme-sales<-3']);
    // The alert agents get a notice built from the headers: never the report's subject or body
    assert.deepStrictEqual(h.alerts.map((a) => `${a.target.agentName}<-${a.alert.kind}:${a.alert.uid}`), ['acme-ops<-bounce:1', 'acme-ops<-complaint:2', 'acme-counsel<-complaint:2']);
    assert.deepStrictEqual(h.alerts[0].alert, {
      kind: 'bounce', tenant: 'acme', mailbox: 'acme-desk', folder: 'INBOX', uid: 1, alias: 'sales@acme.example',
      reporterDomain: 'mx.example.com', failedDomains: ['gone.example'],
    });
    const { buildAlertRequest } = await import('../deliver.js');
    const req = JSON.stringify(buildAlertRequest(h.alerts[0].alert, h.alerts[0].target, { bridgeAgent: 'gw@acme', deliveryId: 'd1', now: new Date() }));
    assert.ok(!req.includes('CANARY'), req);
    assert.match(req, /A bounce .* mailbox acme-desk, folder INBOX, UID 1, for sales@acme.example/);
    // A second poll sends nothing again
    await h.poll();
    assert.strictEqual(h.alerts.length, 3);
  });

  it('a bounce alert that AI Maestro refuses never holds the mail or the cursor (information only), and is counted', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1, { to: 'sales@acme.example', from: 'mailer-daemon@mx.example.com', extra: ['Content-Type: multipart/report; report-type=delivery-status; boundary=x'] }));
    h.failFor.add('acme-ops');
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-sales<-1']);
    assert.strictEqual(h.alerts.length, 0);
    assert.strictEqual(h.st.cursors['INBOX#sales'].lastUid, 1);
    assert.strictEqual(h.st.cursors['INBOX#sales'].retries['1'], undefined);
    assert.ok(Object.values(h.st.counters).some((d) => d['alert-failed'] === 1), JSON.stringify(h.st.counters));
  });

  it('when the mail itself is retried, its alert is retried with it and sent once', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1, { to: 'sales@acme.example', from: 'mailer-daemon@mx.example.com', extra: ['Content-Type: multipart/report; report-type=delivery-status; boundary=x'] }));
    h.failFor.add('acme-ops');
    h.failFor.add('acme-sales');
    await h.poll();
    assert.strictEqual(h.st.cursors['INBOX#sales'].retries['1'], 1);
    assert.strictEqual(h.alerts.length, 0);
    h.failFor.delete('acme-ops'); // the notice goes out, the mail fails again
    await h.poll();
    assert.strictEqual(h.alerts.length, 1);
    assert.strictEqual(h.st.cursors['INBOX#sales'].retries['1'], 2);
    h.failFor.clear();
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-sales<-1']);
    assert.strictEqual(h.alerts.length, 1, 'sent once');
  });
});

describe('IMAP engine: live aliases (cut-over)', () => {
  it('only aliases live for the folder and UID range are delivered; the rest is logged, not delivered, not recorded', async () => {
    const live = [
      { alias: 'support@acme.example', from_uid: 2 },
      { alias: 'sales@acme.example', from_uid: 1, until_uid: 3 },
      { alias: 'default', from_uid: 1 },
    ];
    const h = await afterFirstRun(acmeRouting({ live }));
    h.client.folders.INBOX.messages.push(
      m(1, { to: 'support@acme.example' }), // below from_uid
      m(2, { to: 'support@acme.example' }),
      m(3, { to: 'sales@acme.example' }), // at until_uid: rolled back
      m(4, { to: 'quotes@acme.example' }), // not in live_aliases
      m(5, { to: 'someone@outside.example' }), // default
      m(6, { to: 'sales@acme.example' }),
    );
    await h.poll();
    assert.deepStrictEqual(h.to().sort(), ['acme-desk<-5', 'acme-support<-2']);
    const logged = h.logs.filter((l) => l.includes('not live'));
    assert.deepStrictEqual(logged.map((l) => l.match(/UID=(\d+)/)![1]), ['1', '3', '4', '6']);
    assert.ok(!Object.keys(h.st.delivered).some((k) => k.startsWith('<m1@') || k.startsWith('<m4@')));
    for (const c of Object.values(h.st.cursors)) assert.strictEqual(c.lastUid, 6);
  });

  it('an empty live_aliases delivers nothing in live mode', async () => {
    const h = await afterFirstRun(acmeRouting({ live: [] }));
    h.client.folders.INBOX.messages.push(m(1), m(2, { to: 'support@acme.example' }));
    await h.poll();
    assert.deepStrictEqual(h.deliveries, []);
  });

  it('spam-folder mail needs a live entry for that folder', async () => {
    const folders = { INBOX: { uidValidity: 7, messages: [] }, Junk: { uidValidity: 3, specialUse: '\\Junk', messages: [] } } as Record<string, FakeFolder>;
    const h = await afterFirstRun(acmeRouting({ spamMode: 'deliver', live: [{ alias: 'sales@acme.example', from_uid: 0 }] }), folders);
    h.client.folders.Junk.messages.push(m(1, { to: 'sales@acme.example' }));
    await h.poll();
    assert.deepStrictEqual(h.deliveries, []);
  });

  it('a live_aliases folder the mailbox does not read is refused', () => {
    const r = acmeRouting({ live: [{ alias: 'sales@acme.example', from_uid: 0, folder: 'Archive' }] });
    r.imap.mailboxes['acme-desk'].spam.folder = 'Junk';
    assert.throws(() => engineHarness(r, inbox([])), /not a folder this mailbox reads/);
  });
});

describe('IMAP engine: per-sender rules (company records)', () => {
  const MON = [`${AUTHSERV}; dkim=pass header.d=monitor.example`];
  function alertsRouting(): any {
    const r = acmeRouting();
    r.routes['alerts@acme.example'] = { agent: 'acme-ops', urgent_rules: [{ from: '@monitor.example', subject_prefix: '[ALERT', max_per_hour: 2 }] };
    const mb = r.imap.mailboxes['acme-desk'];
    mb.groups.rest.aliases.push('alerts@acme.example');
    mb.live_aliases.push({ alias: 'alerts@acme.example', from_uid: 0 });
    return r;
  }
  const urgency = (h: ReturnType<typeof engineHarness>) => h.deliveries.map((d) => [d.email.uid, d.target.urgent === true]);

  it('urgent by authenticated sender and subject prefix, at most max_per_hour an hour', async () => {
    let clock = new Date('2026-12-14T15:00:00Z');
    const h = engineHarness(alertsRouting(), inbox([]), { now: () => clock });
    await h.poll();
    const alert = (uid: number, o: Parameters<typeof rawMail>[0] = {}) => m(uid, { to: 'alerts@acme.example', from: 'alarm@monitor.example', subject: '[ALERT] disk full', ar: MON, ...o });
    h.client.folders.INBOX.messages.push(
      // Before the cap is used: each of these must fail on its own merits
      alert(1, { ar: [] }), // not authenticated
      alert(2, { subject: 'Weekly report' }), // other subject
      alert(3, { from: 'alarm@monitor.example.evil', ar: [`${AUTHSERV}; dkim=pass header.d=monitor.example.evil`] }),
      alert(4), alert(5), alert(6), // the third is over the cap
    );
    await h.poll();
    assert.deepStrictEqual(urgency(h), [[1, false], [2, false], [3, false], [4, true], [5, true], [6, false]]);
    assert.match(h.logs.join('\n'), /urgent rule 0 of alerts@acme.example over its cap \(2 an hour\)/);
    // An hour later the cap is free again
    clock = new Date('2026-12-14T16:00:01Z');
    h.client.folders.INBOX.messages.push(alert(7));
    await h.poll();
    assert.deepStrictEqual(urgency(h).at(-1), [7, true]);
  });

  it('a retried alert over the cap stays normal priority, even once the cap frees up', async () => {
    let clock = new Date('2026-12-14T15:00:00Z');
    const h = engineHarness(alertsRouting(), inbox([]), { now: () => clock });
    await h.poll();
    const alert = (uid: number) => m(uid, { to: 'alerts@acme.example', from: 'alarm@monitor.example', subject: '[ALERT] x', ar: MON });
    h.client.folders.INBOX.messages.push(alert(1), alert(2));
    await h.poll();
    clock = new Date('2026-12-14T15:30:00Z');
    h.client.folders.INBOX.messages.push(alert(3));
    const failing = { deliver: async (email: any, target: any) => { if (email.uid === 3) throw new Error('500'); h.deliveries.push({ email, target }); } };
    await h.poll(undefined, failing);
    clock = new Date('2026-12-14T16:01:00Z'); // 1 and 2 have left the window; 3's decision has not
    await h.poll();
    assert.deepStrictEqual(urgency(h), [[1, true], [2, true], [3, false]]);
    assert.strictEqual(h.logs.filter((l) => l.includes('over its cap')).length, 1);
  });

  it('a retried alert keeps its urgency and does not use the cap twice', async () => {
    const h = engineHarness(alertsRouting(), inbox([]));
    await h.poll();
    h.client.folders.INBOX.messages.push(m(1, { to: 'alerts@acme.example', from: 'alarm@monitor.example', subject: '[ALERT] x', ar: MON }));
    h.failFor.add('acme-ops');
    await h.poll();
    await h.poll();
    h.failFor.clear();
    await h.poll();
    assert.deepStrictEqual(urgency(h), [[1, true]]);
    assert.strictEqual(Object.values(h.st.urgentHits)[0].length, 1);
  });

  it('full_body_senders: an authenticated listed sender keeps the whole body, still external; others are cut', async () => {
    const r = acmeRouting({ limits: { max_body_chars: 50 } });
    r.imap.mailboxes['acme-desk'].full_body_senders = ['forms@acme.example'];
    const h = await afterFirstRun(r);
    const long = 'w'.repeat(500);
    h.client.folders.INBOX.messages.push(
      m(1, { from: 'forms@acme.example', ar: [AR_PASS], body: long }),
      m(2, { from: 'forms@acme.example', body: long }), // not authenticated
      m(3, { from: 'other@acme.example', ar: [AR_PASS], body: long }), // not listed
    );
    await h.poll();
    const [a, b, c] = h.deliveries.map((d) => d.email);
    assert.ok(a.textBody!.includes(long) && !a.truncated);
    assert.strictEqual(a.trust, 'external');
    for (const e of [b, c]) assert.ok(e.truncated && !e.textBody!.includes(long));
  });
});

describe('IMAP engine: hold list', () => {
  it('held mail is recorded, not delivered, not dead-lettered; delivered once the agent leaves the list', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1, { to: 'jobs@acme.example' }), m(2, { to: 'sales@acme.example' }));
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-sales<-2']);
    assert.strictEqual(h.st.held.length, 1);
    assert.deepStrictEqual(h.st.deadLetters, []);
    assert.strictEqual(h.st.cursors['INBOX#rest'].lastUid, 2); // the cursor moves on; the record keeps the mail
    await h.poll();
    assert.strictEqual(h.deliveries.length, 1); // still held
    // The hold lifts (config reloaded without the agent)
    const lifted = engineHarness(acmeRouting({ hold: [] }), h.client.folders, { dir: h.dir });
    await lifted.poll();
    assert.deepStrictEqual(lifted.to(), ['acme-away<-1']);
    assert.strictEqual(lifted.st.held.length, 0);
    await lifted.poll();
    assert.strictEqual(lifted.deliveries.length, 1);
  });

  it('held mail is found by Message-ID after a UIDVALIDITY change', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1, { to: 'jobs@acme.example' }));
    await h.poll();
    h.client.folders.INBOX = { uidValidity: 8, messages: [{ ...m(1, { to: 'jobs@acme.example' }), uid: 40 }] };
    const lifted = engineHarness(acmeRouting({ hold: [] }), h.client.folders, { dir: h.dir });
    await lifted.poll();
    assert.deepStrictEqual(lifted.to(), ['acme-away<-40']);
  });

  it('held mail that left the mailbox is dropped with a log line', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1, { to: 'jobs@acme.example' }));
    await h.poll();
    h.client.folders.INBOX.messages = [];
    const lifted = engineHarness(acmeRouting({ hold: [] }), h.client.folders, { dir: h.dir });
    await lifted.poll();
    assert.deepStrictEqual(lifted.deliveries, []);
    assert.strictEqual(lifted.st.held.length, 0);
    assert.match(lifted.logs.join('\n'), /no longer in the mailbox/);
  });
});

describe('IMAP engine: trust', () => {
  it('an allowlisted, authenticated sender is operator; a stranger is external', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1, { from: 'boss@acme.example', ar: [AR_PASS] }), m(2, { from: 'x@outside.example', ar: [AR_PASS] }));
    await h.poll();
    assert.deepStrictEqual(h.deliveries.map((d) => d.email.trust), ['operator', 'external']);
    assert.strictEqual(h.deliveries[0].email.auth.via, 'dmarc');
  });

  it('a spoofed operator is quarantined: not delivered, no subject or address kept or logged', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(
      m(1, { from: 'boss@acme.example', ar: [AR_FAIL], subject: 'SPOOF-SUBJECT', body: 'SPOOF-BODY' }),
      m(2, { from: 'boss@acme.example', ar: [AR_PASS.replace(AUTH, 'evil.example')], subject: 'SPOOF-SUBJECT' }),
    );
    await h.poll();
    assert.deepStrictEqual(h.deliveries, []);
    assert.strictEqual(h.st.spoofed.length, 2);
    assert.deepStrictEqual(h.client.downloads, []); // the body is never fetched
    const kept = JSON.stringify(h.st) + h.logs.join('\n');
    for (const s of ['SPOOF-SUBJECT', 'SPOOF-BODY', 'boss@']) assert.ok(!kept.includes(s), s);
    assert.strictEqual(h.st.spoofed[0].senderDomain, 'acme.example');
  });

  it('no authserv_id (G8): every sender is outside; trusted senders, sender rules and urgent rules are off', async () => {
    const r = acmeRouting();
    delete r.imap.mailboxes['acme-desk'].authserv_id;
    r.imap.mailboxes['acme-desk'].operator_senders = ['boss@acme.example'];
    r.routes['alerts@acme.example'] = { agent: 'acme-ops', urgent_rules: [{ from: '@monitor.example', subject_prefix: '[ALERT', max_per_hour: 5 }] };
    r.imap.mailboxes['acme-desk'].groups.rest.aliases.push('alerts@acme.example');
    r.imap.mailboxes['acme-desk'].live_aliases.push({ alias: 'alerts@acme.example', from_uid: 0 });
    const h = await afterFirstRun(r);
    h.client.folders.INBOX.messages.push(
      // Each would be operator, routed by the sender rule, or urgent with a working authserv_id
      m(1, { from: 'boss@acme.example', ar: [AR_PASS] }),
      m(2, { from: 'boss@acme.example', ar: [AR_FAIL] }),
      m(3, { to: 'dev@acme.example', from: 'noreply@ci.example', ar: [`${AUTHSERV}; dkim=pass header.d=ci.example`] }),
      m(4, { to: 'alerts@acme.example', from: 'alarm@monitor.example', subject: '[ALERT] disk', ar: [`${AUTHSERV}; dkim=pass header.d=monitor.example`] }),
    );
    await h.poll();
    assert.deepStrictEqual(h.deliveries.map((d) => [d.email.uid, d.email.trust, d.target.agentName, d.target.urgent === true]),
      [[1, 'external', 'acme-sales', false], [2, 'external', 'acme-sales', false], [3, 'external', 'acme-dev', false], [4, 'external', 'acme-ops', false]]);
    assert.strictEqual(h.st.spoofed.length, 0, 'nothing quarantined: without an authserv_id no mail can be judged spoofed');
  });
});
const AUTH = 'mx.example.com';

describe('IMAP engine: spoofed records cap (max_spoofed_records)', () => {
  it('defaults to 5,000; set lower, the oldest records go and are counted', async () => {
    const { DEFAULT_LIMITS } = await import('../mail-config.js');
    assert.strictEqual(DEFAULT_LIMITS.maxSpoofedRecords, 5000);
    const h = await afterFirstRun(acmeRouting({ limits: { max_spoofed_records: 2 } }));
    h.client.folders.INBOX.messages.push(...[1, 2, 3].map((uid) => m(uid, { from: 'boss@acme.example', ar: [AR_FAIL] })));
    await h.poll();
    assert.deepStrictEqual(h.st.spoofed.map((r) => r.uid), [2, 3]);
    assert.strictEqual(Object.values(h.st.counters)[0]['spoofed-records-dropped'], 1);
    // The cap holds across a save and a restart (the store does not trim them back to another number)
    h.restart();
    assert.strictEqual(h.st.spoofed.length, 2);
    // Saving never trims them to another number: 1,500 records stay 1,500 under the default cap
    const { prune, emptyMailbox } = await import('../imap-state.js');
    const box = emptyMailbox();
    box.spoofed = Array.from({ length: 1500 }, (_, i) => ({ folder: 'INBOX', uid: i, messageIdHash: '-', alias: 'x', senderDomain: 'y', reason: 'z', at: '' }));
    prune(box, Date.now());
    assert.strictEqual(box.spoofed.length, 1500);
  });
});

describe('IMAP engine: a stalled body read', () => {
  it('is a connection problem (the poll backs off), never a retry or a dead letter against the mail', async () => {
    const { Readable } = await import('node:stream');
    const { BodyTimeout } = await import('../imap-mail.js');
    const h = await afterFirstRun(acmeRouting({ limits: { max_send_retries: 1 } }));
    h.client.folders.INBOX.messages.push(m(1));
    const streams: InstanceType<typeof Readable>[] = [];
    h.client.download = async () => { const s = new Readable({ read() {} }); streams.push(s); return s; };
    for (let i = 0; i < 2; i++) {
      await assert.rejects(h.poll(undefined, { bodyTimeoutMs: 50 }), (err) => err instanceof BodyTimeout);
      assert.deepStrictEqual(h.st.cursors['INBOX#sales'].retries, {});
      assert.strictEqual(h.st.cursors['INBOX#sales'].lastUid, 0);
      assert.deepStrictEqual(h.st.deadLetters, []);
    }
    assert.ok(streams.every((s) => s.destroyed), 'every body stream was destroyed');
    assert.deepStrictEqual(h.deliveries, []);
  });

  it('after max_body_timeouts polls the mail goes out headers only, marked, and the group moves on', async () => {
    const { Readable } = await import('node:stream');
    const { BodyTimeout } = await import('../imap-mail.js');
    const h = await afterFirstRun(acmeRouting({ limits: { max_body_timeouts: 2 } }));
    h.client.folders.INBOX.messages.push(m(1), m(2));
    const real = h.client.download.bind(h.client);
    h.client.download = async (uid, max) => uid === 1 ? new Readable({ read() {} }) : real(uid, max);
    for (let i = 0; i < 2; i++) {
      await assert.rejects(h.poll(undefined, { bodyTimeoutMs: 50 }), (err) => err instanceof BodyTimeout);
      assert.strictEqual(h.st.cursors['INBOX#sales'].lastUid, 0, 'the group waits while the count is under the limit');
    }
    await h.poll(undefined, { bodyTimeoutMs: 50 });
    assert.deepStrictEqual(h.to(), ['acme-sales<-1', 'acme-sales<-2']);
    const first = h.deliveries[0].email;
    assert.strictEqual(first.headersOnly, true);
    assert.strictEqual(first.bodyTimedOut, true);
    assert.strictEqual(first.textBody, null);
    assert.strictEqual(h.deliveries[1].email.bodyTimedOut, undefined);
    assert.strictEqual(h.st.cursors['INBOX#sales'].lastUid, 2);
    assert.deepStrictEqual(h.st.bodyTimeouts, {});
    assert.deepStrictEqual(h.st.deadLetters, []);
    assert.match(h.logs.join('\n'), /body read did not finish on 2 polls: delivered with its headers only/);
  });

  it('a read the process never came back from (a crash) counts as unfinished: headers only after the limit', async () => {
    const h = await afterFirstRun(acmeRouting({ limits: { max_body_timeouts: 2 } }));
    h.client.folders.INBOX.messages.push(m(1));
    const real = h.client.download.bind(h.client);
    // The process dies inside the read: the poll never returns, only the saved state is left. Each abandoned poll
    // stays parked in its read for good (never let go), so it cannot deliver later
    for (let i = 0; i < 2; i++) {
      let reached!: () => void;
      const inRead = new Promise<void>((r) => { reached = r; });
      h.client.download = () => { reached(); return new Promise(() => {}); };
      void h.poll();
      await inRead;
      h.restart();
    }
    h.client.download = real;
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-sales<-1']);
    assert.strictEqual(h.deliveries[0].email.bodyTimedOut, true);
    assert.deepStrictEqual(h.st.bodyTimeouts, {});
  });

  it('a mail whose body cannot be parsed goes out headers only before the retries dead-letter it; a read that ends clears its count', async () => {
    const h = await afterFirstRun(acmeRouting({ limits: { max_send_retries: 3, max_body_timeouts: 2 } }));
    h.client.folders.INBOX.messages.push(m(1), m(2));
    const real = h.client.download.bind(h.client);
    h.client.download = async (uid, max) => { if (uid === 1) throw new Error('bad message'); return real(uid, max); };
    for (let i = 0; i < 2; i++) await h.poll();
    assert.strictEqual(h.deliveries.length, 0);
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-sales<-1', 'acme-sales<-2']);
    assert.strictEqual(h.deliveries[0].email.bodyTimedOut, true);
    assert.strictEqual(h.deliveries[1].email.bodyTimedOut, undefined, 'the next mail read whole');
    assert.deepStrictEqual(h.st.deadLetters, []);
    assert.deepStrictEqual(h.st.bodyTimeouts, {});
  });

  it('the count is kept until every reader passed the mail, then pruned', async () => {
    const { Readable } = await import('node:stream');
    const h = await afterFirstRun(acmeRouting({ limits: { max_body_timeouts: 1 } }));
    // One mail for two groups (sales and support): both must see the count reached by the first
    h.client.folders.INBOX.messages.push(m(1, { to: 'sales@acme.example', cc: 'support@acme.example' }));
    const real = h.client.download.bind(h.client);
    h.client.download = async (uid, max) => uid === 1 ? new Readable({ read() {} }) : real(uid, max);
    await assert.rejects(h.poll(undefined, { bodyTimeoutMs: 50 }));
    await h.poll(undefined, { bodyTimeoutMs: 50 });
    assert.strictEqual(h.deliveries.length, 2, JSON.stringify(h.to()));
    assert.ok(h.deliveries.every((d) => d.email.bodyTimedOut === true));
    assert.deepStrictEqual(h.st.bodyTimeouts, {}, 'pruned once every cursor passed it');
    // A count from an old numbering, or for a mail every cursor passed, is pruned; one still ahead of a cursor stays
    h.st.bodyTimeouts['INBOX|1|1'] = 1;
    h.st.bodyTimeouts['INBOX|7|1'] = 1;
    h.st.bodyTimeouts['INBOX|7|999'] = 1;
    h.client.download = real;
    await h.poll();
    assert.deepStrictEqual(Object.keys(h.st.bodyTimeouts), ['INBOX|7|999']);
  });

  it('held mail whose body stalls every poll goes out headers only and never blocks the groups', async () => {
    const { Readable } = await import('node:stream');
    const { BodyTimeout } = await import('../imap-mail.js');
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1, { to: 'jobs@acme.example' }));
    await h.poll();
    const lifted = engineHarness(acmeRouting({ hold: [] }), h.client.folders, { dir: h.dir });
    lifted.client.folders.INBOX.messages.push(m(2));
    const real = lifted.client.download.bind(lifted.client);
    lifted.client.download = async (uid, max) => uid === 1 ? new Readable({ read() {} }) : real(uid, max);
    for (let i = 0; i < 3; i++) await assert.rejects(lifted.poll(undefined, { bodyTimeoutMs: 50 }), (err) => err instanceof BodyTimeout);
    await lifted.poll(undefined, { bodyTimeoutMs: 50 });
    assert.deepStrictEqual(lifted.to(), ['acme-away<-1', 'acme-sales<-2']);
    assert.strictEqual(lifted.deliveries[0].email.bodyTimedOut, true);
    assert.strictEqual(lifted.st.held.length, 0);
  });
});

describe('IMAP engine: size caps and attachments', () => {
  it('a message over max_fetch_bytes is delivered with headers only, never downloaded', async () => {
    const h = await afterFirstRun(acmeRouting({ limits: { max_fetch_bytes: 500 } }));
    h.client.folders.INBOX.messages.push(m(1, { body: 'x'.repeat(2000) }));
    await h.poll();
    assert.strictEqual(h.deliveries[0].email.headersOnly, true);
    assert.strictEqual(h.deliveries[0].email.truncated, true);
    assert.strictEqual(h.deliveries[0].email.textBody, null);
    assert.deepStrictEqual(h.client.downloads, []);
  });

  it('a header block over max_header_bytes is skipped (dead letter by UID), the cursor moves on', async () => {
    const h = await afterFirstRun(acmeRouting({ limits: { max_header_bytes: 300 } }));
    h.client.folders.INBOX.messages.push(m(1, { extra: [`X-Big: ${'y'.repeat(400)}`] }), m(2));
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-sales<-2']);
    assert.match(h.st.deadLetters[0].reason, /header block over 300 bytes/);
  });

  it('attachments are staged on disk, delivered, and the staging is removed; oversized ones are dropped', async () => {
    const h = await afterFirstRun(acmeRouting({ limits: { max_attachment_bytes: 1000 } }));
    h.client.folders.INBOX.messages.push(
      m(1, { attachment: { name: 'small.bin', content: Buffer.alloc(800, 7) } }),
      m(2, { attachment: { name: 'big.bin', content: Buffer.alloc(5000, 7) } }),
    );
    await h.poll();
    const [a, b] = h.deliveries.map((d) => d.email.attachments[0]);
    assert.strictEqual(a.size, 800);
    assert.ok(a.content!.equals(Buffer.alloc(800, 7)));
    assert.strictEqual(b.dropped, 'too-large');
    assert.strictEqual(b.stagedPath, undefined);
    assert.deepStrictEqual(fs.readdirSync(h.stageRoot), []);
  });
});

describe('IMAP engine: spam folder', () => {
  const folders = () => ({ INBOX: { uidValidity: 7, messages: [] }, Junk: { uidValidity: 3, specialUse: '\\Junk', messages: [] } } as Record<string, FakeFolder>);
  it('ignore: the spam folder is never opened', async () => {
    const h = await afterFirstRun(acmeRouting({ spamMode: 'ignore' }), folders());
    await h.poll();
    assert.ok(!h.client.opened.includes('Junk'));
  });
  it('count: headers counted per alias and sender domain, nothing delivered, no body fetched', async () => {
    const h = await afterFirstRun(acmeRouting({ spamMode: 'count' }), folders());
    h.client.folders.Junk.messages.push(m(1, { to: 'sales@acme.example', from: 'x@spam.example' }), m(2, { to: 'nobody@outside.example', from: 'y@spam.example' }));
    await h.poll();
    assert.deepStrictEqual(h.deliveries, []);
    assert.deepStrictEqual(h.client.downloads, []);
    const day = Object.values(h.st.counters)[0];
    assert.strictEqual(day['spam:sales@acme.example:spam.example'], 1);
    assert.strictEqual(day['spam:none:spam.example'], 1);
  });
  it('deliver: routed like the inbox, flagged as spam folder (trust forced external downstream)', async () => {
    const h = await afterFirstRun(acmeRouting({ spamMode: 'deliver' }), folders());
    h.client.folders.Junk.messages.push(m(1, { to: 'sales@acme.example', from: 'boss@acme.example', ar: [AR_PASS] }));
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-sales<-1']);
    assert.strictEqual(h.deliveries[0].email.spamFolder, true);
    assert.strictEqual(h.deliveries[0].email.folder, 'Junk');
  });
});

describe('IMAP engine: shadow mode', () => {
  it('delivers nothing, stages nothing, logs one line per mail with no subject, body or outside address', async () => {
    const h = engineHarness(acmeRouting(), inbox([]), { shadow: true });
    await h.poll();
    h.client.folders.INBOX.messages.push(
      m(1, { to: 'security@acme.example', from: 'secret.person@outside.example', subject: 'SHADOW-SUBJECT', body: 'SHADOW-BODY', attachment: { name: 'a.bin', content: Buffer.alloc(10) } }),
    );
    let called = false;
    await h.poll(undefined, { deliver: async () => { called = true; } });
    assert.strictEqual(called, false);
    assert.ok(!fs.existsSync(h.stageRoot));
    const line = h.logs.find((l) => l.includes('UID=1'))!;
    const lines = h.logs.filter((l) => l.includes('UID=1'));
    assert.strictEqual(line, lines[0]);
    assert.match(lines[0], /^\[SHADOW\] \[IMAP\] acme-desk: INBOX group=rest UID=1 alias=security@acme.example via=to agent=acme-security rule=exact held=no trust=external sender-domain=outside.example authserv-ids=\[\] size=\d+ attachments=1$/);
    assert.match(lines[1], /agent=acme-counsel rule=exact copy held=no/);
    const all = h.logs.join('\n');
    for (const s of ['SHADOW-SUBJECT', 'SHADOW-BODY', 'secret.person']) assert.ok(!all.includes(s), s);
  });
});

describe('IMAP engine: review fixes', () => {
  it('one mail that cannot be read is retried and dead-lettered; it never blocks the mailbox', async () => {
    const h = await afterFirstRun(acmeRouting({ limits: { max_send_retries: 3 } }));
    h.client.folders.INBOX.messages.push(m(1), m(2, { to: 'support@acme.example' }), m(3));
    h.client.failDownload.add(1);
    await h.poll();
    // support's group is not blocked by the sales mail
    assert.deepStrictEqual(h.to(), ['acme-support<-2']);
    assert.strictEqual(h.st.cursors['INBOX#sales'].retries['1'], 1);
    await h.poll();
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-support<-2', 'acme-sales<-3']);
    assert.strictEqual(h.st.deadLetters.length, 1);
    assert.match(h.logs.join('\n'), /UID 1 could not be read or routed: NO \[UNAVAILABLE\]/);
  });

  it('a dropped connection is not counted against the mail: the poll throws for backoff', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1));
    h.client.failDownload.add(1);
    h.client.connected = false;
    await assert.rejects(h.poll(), /UNAVAILABLE/);
    assert.deepStrictEqual(h.st.cursors['INBOX#sales'].retries, {});
  });

  it('no route and AI Maestro\'s index unreachable: retried, never sent to the tenant default', async () => {
    const r = acmeRouting();
    delete r.routes['jobs@acme.example'];
    r.imap.hold = [];
    const h = await afterFirstRun(r);
    h.client.folders.INBOX.messages.push(m(1, { to: 'jobs@acme.example' }));
    await h.poll();
    assert.deepStrictEqual(h.deliveries, []);
    assert.strictEqual(h.st.cursors['INBOX#rest'].retries['1'], 1);
  });

  it('unmatched mail carries no sender-written address as its alias (logs, counters, the delivery)', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1, { to: 'canary-friend@outside.example' }));
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-desk<-1']);
    assert.strictEqual(h.deliveries[0].email.alias, '');
    const kept = JSON.stringify(h.st) + h.logs.join('\n');
    assert.ok(!kept.includes('canary-friend'), kept);
    const s = engineHarness(acmeRouting(), inbox([]), { shadow: true });
    await s.poll();
    s.client.folders.INBOX.messages.push(m(1, { to: 'canary-friend@outside.example' }));
    await s.poll();
    assert.ok(!s.logs.join('\n').includes('canary-friend'));
    assert.match(s.logs.join('\n'), /alias=default/);
  });

  it('a route of another mailbox (not in this mailbox\'s groups) is unmatched here', async () => {
    const r = acmeRouting();
    r.routes['billing@acme.example'] = { agent: 'acme-finance' };
    const h = await afterFirstRun(r);
    h.client.folders.INBOX.messages.push(m(1, { to: 'billing@acme.example' }));
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-desk<-1']);
  });

  it('a live_aliases entry added later at or below the cursor is refused with an alarm, never silently short', async () => {
    const live = [{ alias: 'sales@acme.example', from_uid: 0 }, { alias: 'default', from_uid: 0 }];
    const h = await afterFirstRun(acmeRouting({ live }));
    h.client.folders.INBOX.messages.push(m(1, { to: 'support@acme.example' }), m(2, { to: 'support@acme.example' }));
    await h.poll(); // support not live: logged only; its cursor passes 1 and 2
    const later = acmeRouting({ live: [...live, { alias: 'support@acme.example', from_uid: 1 }, { alias: 'quotes@acme.example', from_uid: 3 }] });
    const g = engineHarness(later, h.client.folders, { dir: h.dir });
    g.client.folders.INBOX.messages.push(m(3, { to: 'support@acme.example' }), m(4, { to: 'quotes@acme.example' }));
    await g.poll();
    assert.deepStrictEqual(g.to(), ['acme-sales<-4']);
    assert.match(g.logs.join('\n'), /ALARM live_aliases support@acme.example in INBOX from_uid 1 refused: it is not above the cursor \(UID 2\)/);
    assert.deepStrictEqual(g.st.liveRefused, ['INBOX|support@acme.example|1|7']);
  });

  it('IMAP_SEED_FILE seeds only the first start, never a cursor added later', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1), m(2));
    await h.poll();
    delete h.st.cursors['INBOX#rest'];
    h.client.folders.INBOX.messages.push(m(3, { to: 'someone@outside.example' }));
    await h.poll(undefined, { seed: () => ({ uidValidity: 7, lastUid: 0 }) });
    assert.deepStrictEqual(h.to(), ['acme-sales<-1', 'acme-sales<-2']);
    assert.strictEqual(h.st.cursors['INBOX#rest'].lastUid, 3);
  });

  it('a host change resets the cursors (first-run rule)', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1));
    const r = acmeRouting();
    r.imap.mailboxes['acme-desk'].host = 'imap2.example.com';
    const g = engineHarness(r, h.client.folders, { dir: h.dir });
    await g.poll();
    assert.deepStrictEqual(g.deliveries, []);
    assert.match(g.logs.join('\n'), /host changed \(imap.example.com -> imap2.example.com\); cursors reset/);
  });

  it('held mail replays in UID order, at most REPLAY_PER_POLL a poll', async () => {
    const h = await afterFirstRun();
    for (let u = REPLAY_PER_POLL + 2; u >= 1; u--) h.client.folders.INBOX.messages.push(m(u, { to: 'jobs@acme.example' }));
    h.client.folders.INBOX.messages.sort((a, b) => a.uid - b.uid);
    await h.poll();
    h.st.held.reverse();
    const lifted = engineHarness(acmeRouting({ hold: [] }), h.client.folders, { dir: h.dir });
    await lifted.poll();
    assert.strictEqual(lifted.deliveries.length, REPLAY_PER_POLL);
    assert.deepStrictEqual(lifted.deliveries.slice(0, 3).map((d) => d.email.uid), [1, 2, 3]);
    await lifted.poll();
    assert.strictEqual(lifted.deliveries.length, REPLAY_PER_POLL + 2);
  });

  it('held records are capped per agent; past the cap the mail is not recorded, with an alarm', async () => {
    const h = await afterFirstRun();
    const target = { agentAddress: 'acme-away@acme.aimaestro.local', agentName: 'acme-away', displayName: 'acme-away', matchType: 'exact' as const };
    for (let i = 0; i < HELD_MAX_PER_AGENT; i++) {
      h.st.held.push({ key: `k${i}`, folder: 'INBOX', uidValidity: 7, uid: 100000 + i, messageId: null, alias: 'jobs@acme.example', target, heldAt: '', attempts: 0, spam: false });
    }
    h.client.folders.INBOX.messages.push(m(1, { to: 'jobs@acme.example' }));
    await h.poll();
    assert.strictEqual(h.st.held.length, HELD_MAX_PER_AGENT);
    assert.match(h.logs.join('\n'), /ALARM INBOX UID 1 not recorded for acme-away/);
  });

  it('held replay after a UIDVALIDITY change needs the exact Message-ID (SEARCH is a substring match)', async () => {
    const h = await afterFirstRun();
    h.client.folders.INBOX.messages.push(m(1, { to: 'jobs@acme.example', messageId: '<abc@x.example>' }));
    await h.poll();
    h.client.folders.INBOX = { uidValidity: 8, messages: [{ uid: 9, raw: rawMail({ to: 'jobs@acme.example', messageId: '<zz-<abc@x.example>-zz>' }) }] };
    const lifted = engineHarness(acmeRouting({ hold: [] }), h.client.folders, { dir: h.dir });
    await lifted.poll();
    assert.deepStrictEqual(lifted.deliveries, []);
    assert.match(lifted.logs.join('\n'), /no longer in the mailbox/);
  });
});

describe('IMAP engine: live_aliases never go live below a cursor (re-review cases)', () => {
  const sales = (fromUid: number) => [{ alias: 'sales@acme.example', from_uid: fromUid }];
  const alarms = (logs: string[]) => logs.filter((l) => l.includes('ALARM live_aliases'));

  it('(a) a group cursor created after the mailbox has state judges its entries against the cursor', async () => {
    const h = await afterFirstRun(acmeRouting({ live: [] }));
    for (let u = 1; u <= 5; u++) h.client.folders.INBOX.messages.push(m(u, { to: 'support@acme.example' }));
    await h.poll(); // support not live: logged only; its cursor passes 1-5
    const r = acmeRouting({ live: [{ alias: 'support@acme.example', from_uid: 3 }] });
    const groups = r.imap.mailboxes['acme-desk'].groups;
    groups.helpdesk = groups.support;
    delete groups.support;
    const g = engineHarness(r, h.client.folders, { dir: h.dir });
    g.client.folders.INBOX.messages.push(m(6, { to: 'support@acme.example' }));
    await g.poll({ groups: ['helpdesk', 'sales', 'rest'], spam: false });
    assert.deepStrictEqual(g.deliveries, []);
    assert.match(alarms(g.logs).join('\n'), /support@acme.example in INBOX from_uid 3 refused: it is not above the cursor \(UID 6\)/);
    assert.deepStrictEqual(g.st.liveRefused, ['INBOX|support@acme.example|3|7']);
  });

  it('(b) after a UIDVALIDITY change accepted entries do not carry over: refused with an alarm, a new entry goes live', async () => {
    const h = await afterFirstRun(acmeRouting({ live: sales(1) }));
    h.client.folders.INBOX.messages.push(m(1));
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-sales<-1']);
    h.client.folders.INBOX = { uidValidity: 8, messages: [] };
    await h.poll();
    h.client.folders.INBOX.messages.push(m(2));
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-sales<-1']);
    assert.match(alarms(h.logs).join('\n'), /sales@acme.example in INBOX from_uid 1 refused: the folder's UIDs were renumbered/);
    // Negative control: the operator re-issues the entry above the new cursor
    const g = engineHarness(acmeRouting({ live: sales(3) }), h.client.folders, { dir: h.dir });
    g.client.folders.INBOX.messages.push(m(3));
    await g.poll();
    assert.deepStrictEqual(g.to(), ['acme-sales<-3']);
  });

  it('(c) after a host change accepted entries do not carry over: refused with an alarm, a new entry goes live', async () => {
    const h = await afterFirstRun(acmeRouting({ live: sales(1) }));
    h.client.folders.INBOX.messages.push(m(1));
    await h.poll();
    assert.deepStrictEqual(h.to(), ['acme-sales<-1']);
    const moved = (live: unknown[]) => { const r = acmeRouting({ live }); r.imap.mailboxes['acme-desk'].host = 'imap2.example.com'; return r; };
    const g = engineHarness(moved(sales(1)), h.client.folders, { dir: h.dir });
    await g.poll();
    g.client.folders.INBOX.messages.push(m(2));
    await g.poll();
    assert.deepStrictEqual(g.deliveries, []);
    assert.match(alarms(g.logs).join('\n'), /sales@acme.example in INBOX from_uid 1 refused: the folder's UIDs were renumbered/);
    const k = engineHarness(moved(sales(3)), h.client.folders, { dir: h.dir });
    k.client.folders.INBOX.messages.push(m(3));
    await k.poll();
    assert.deepStrictEqual(k.to(), ['acme-sales<-3']);
  });

  it('(d) a seeded first start refuses an entry at or below the seed; above it goes live', async () => {
    const mail = () => inbox([1, 2, 3, 4, 5].map((u) => m(u)));
    const h = engineHarness(acmeRouting({ live: sales(3) }), mail());
    await h.poll(undefined, { firstRunAllowed: false, seed: () => ({ uidValidity: 7, lastUid: 5 }) });
    h.client.folders.INBOX.messages.push(m(6));
    await h.poll();
    assert.deepStrictEqual(h.deliveries, []);
    assert.match(alarms(h.logs).join('\n'), /from_uid 3 refused: it is not above the cursor \(UID 5\)/);
    const g = engineHarness(acmeRouting({ live: sales(6) }), mail());
    await g.poll(undefined, { firstRunAllowed: false, seed: () => ({ uidValidity: 7, lastUid: 5 }) });
    g.client.folders.INBOX.messages.push(m(6));
    await g.poll();
    assert.deepStrictEqual(g.to(), ['acme-sales<-6']);
    assert.deepStrictEqual(alarms(g.logs), []);
  });
});
