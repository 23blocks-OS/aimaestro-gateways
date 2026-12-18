import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  parseRouting, parseDuration, parseMailMode, parseMailboxCredentials, requireCredentials, secretKeyPaths, ConfigError,
} from '../mail-config.js';

/** A full, valid company file (Acme). Each test breaks one thing in a copy. */
function acme(): any {
  return {
    routes: {
      'sales@acme.example': { agent: 'acme-sales' },
      'quotes@acme.example': { agent: 'acme-sales' },
      'orders@acme.example': { agent: 'acme-sales' },
      'deals@acme.example': { agent: 'acme-sales' },
      'support@acme.example': { agent: 'acme-support', urgent: true },
      'security@acme.example': { agents: ['acme-security', 'acme-counsel'] },
      'dev@acme.example': { agent: 'acme-dev', from_rules: [{ from: 'noreply@ci.example', agent: 'acme-ci' }, { from: '@builds.example', agents: ['acme-ci', 'acme-ops'] }] },
    },
    defaults: { acme: { agent: 'acme-desk' } },
    imap: {
      timezone: 'America/New_York',
      business_hours: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '08:00', end: '18:00' },
      schedules: {
        'fast-24x7': { every: '5m' },
        'slow-24x7': { every: '30m' },
        'fast-business': { every: '5m', window: 'business_hours' },
      },
      hold: ['acme-away'],
      mailboxes: {
        'acme-desk': {
          tenant: 'acme', host: 'imap.example.com', credential: 'acme-desk', authserv_id: 'mx.example.com',
          spam: { folder: 'auto', mode: 'deliver', every: '30m' },
          alerts: { bounce: ['acme-ops'], complaint: ['acme-ops', 'acme-counsel'] },
          groups: {
            urgent: { schedule: 'fast-24x7', aliases: ['support@acme.example'] },
            sales: { schedule: 'fast-business', aliases: ['sales@acme.example', 'quotes@acme.example', 'orders@acme.example', 'deals@acme.example'] },
            rest: { schedule: 'slow-24x7', default: true, aliases: [] },
          },
        },
        'acme-billing': {
          tenant: 'acme', host: 'imap.example.com', credential: 'acme-billing', authserv_id: 'mx.example.com', folder: 'Billing',
          default_agent: 'acme-finance',
          groups: { all: { schedule: 'slow-24x7', default: true, aliases: ['security@acme.example', 'dev@acme.example'] } },
        },
      },
    },
  };
}

describe('routing.yaml schema: a valid company file', () => {
  it('parses routes, copies, sender rules, mailboxes, groups, spam, alerts and hold', () => {
    const r = parseRouting(acme());
    assert.deepStrictEqual(r.routes['security@acme.example'].agents, ['acme-security', 'acme-counsel']);
    assert.strictEqual(r.routes['security@acme.example'].agent, 'acme-security');
    assert.strictEqual(r.routes['support@acme.example'].urgent, true);
    assert.deepStrictEqual(r.routes['dev@acme.example'].fromRules, [
      { from: 'noreply@ci.example', agents: ['acme-ci'] },
      { from: '@builds.example', agents: ['acme-ci', 'acme-ops'] },
    ]);
    const imap = r.imap!;
    assert.strictEqual(imap.error, null);
    assert.deepStrictEqual(imap.mailboxErrors, {});
    assert.deepStrictEqual(imap.mailboxes.map((m) => m.name), ['acme-desk', 'acme-billing']);
    const desk = imap.mailboxes[0];
    assert.strictEqual(desk.port, 993);
    assert.strictEqual(desk.folder, 'INBOX');
    assert.deepStrictEqual(desk.spam, { folder: 'auto', mode: 'deliver', schedule: { everyMs: 30 * 60_000, window: false } });
    assert.deepStrictEqual(desk.alerts, { bounce: ['acme-ops'], complaint: ['acme-ops', 'acme-counsel'] });
    assert.deepStrictEqual(imap.hold, ['acme-away']);
    assert.deepStrictEqual(imap.businessHours, { days: [1, 2, 3, 4, 5], startMin: 480, endMin: 1080 });
    assert.strictEqual(imap.mailboxes[1].folder, 'Billing');
    assert.strictEqual(imap.mailboxes[1].defaultAgent, 'acme-finance');
  });

  it('a second company is configuration only: same code, another file', () => {
    const other = JSON.parse(JSON.stringify(acme()).replaceAll('acme', 'globex'));
    const r = parseRouting(other);
    assert.deepStrictEqual(r.imap!.mailboxErrors, {});
    assert.deepStrictEqual(r.imap!.mailboxes.map((m) => m.tenant), ['globex', 'globex']);
  });

  it('a file without an imap section keeps working as before (Mandrill only)', () => {
    const r = parseRouting({ routes: { 'a@acme.example': { agent: 'x', host: 'ignored' } }, defaults: { acme: { agent: 'y' } } });
    assert.strictEqual(r.imap, null);
    assert.strictEqual(r.routes['a@acme.example'].agent, 'x');
    assert.deepStrictEqual(parseRouting(null), { routes: {}, defaults: {}, imap: null });
  });

  it('route addresses are matched case-insensitively (stored lower case)', () => {
    const r = parseRouting({ routes: { 'Sales@ACME.example': { agent: 'x' } } });
    assert.ok(r.routes['sales@acme.example']);
  });
});

describe('routing.yaml schema: the whole file is refused', () => {
  for (const key of ['password', 'app_password', 'secret', 'token', 'Password', 'passwd', 'pass', 'api_key', 'apikey', 'access_token', 'client_secret', 'private_key']) {
    it(`a "${key}" key anywhere in the file`, () => {
      const f = acme();
      f.imap.mailboxes['acme-desk'][key] = 'x';
      assert.throws(() => parseRouting(f), (e: Error) => e instanceof ConfigError && e.message.includes(`imap.mailboxes.acme-desk.${key}`));
    });
  }
  it('names that only look alike are not secrets', () => {
    assert.deepStrictEqual(secretKeyPaths({ credential: 'x', passport: 1, token_count: 2, compass: 3 }), []);
  });
  it('a typo in any key is refused, not ignored', () => {
    const at = (mutate: (f: any) => void) => { const f = acme(); mutate(f); return f; };
    assert.throws(() => parseRouting(at((f) => { f.route = {}; })), /routing file: unknown key "route"/);
    assert.throws(() => parseRouting(at((f) => { f.routes['dev@acme.example'].from_rule = []; })), /unknown key "from_rule"/);
    assert.throws(() => parseRouting(at((f) => { f.routes['support@acme.example'].urgnet = true; })), /unknown key "urgnet"/);
    assert.throws(() => parseRouting(at((f) => { f.routes['dev@acme.example'].from_rules[0].agnet = 'x'; })), /unknown key "agnet"/);
    assert.match(parseRouting(at((f) => { f.imap.bussiness_hours = {}; })).imap!.error!, /unknown key "bussiness_hours"/);
    assert.match(parseRouting(at((f) => { f.imap.schedules['fast-24x7'].windw = 'x'; })).imap!.error!, /unknown key "windw"/);
    const mb = (mutate: (d: any) => void) => parseRouting(at((f) => mutate(f.imap.mailboxes['acme-desk']))).imap!.mailboxErrors['acme-desk'];
    assert.match(mb((d) => { d.alert = {}; }), /unknown key "alert"/);
    assert.match(mb((d) => { d.spam.mod = 'count'; }), /unknown key "mod"/);
    assert.match(mb((d) => { d.groups.sales.alias = []; }), /unknown key "alias"/);
    // The UI's host key, and the sections other parts own, are accepted
    assert.doesNotThrow(() => parseRouting(at((f) => { f.routes['sales@acme.example'].host = 'h'; f.imap.outbound = {}; f.imap.timers = {}; })));
  });
  it('agent names are AMP names: letters, digits, _ and - only', () => {
    for (const bad of ['a b', 'x@y', '../x', '']) {
      assert.throws(() => parseRouting({ routes: { 'a@acme.example': { agent: bad } } }), /agent names may hold/, bad);
    }
    assert.match(parseRouting({ defaults: { acme: { agent: 'd' } }, imap: { hold: ['a/b'] } }).imap!.error!, /agent names may hold/);
  });
  it('negative control: the same file without the secret parses', () => {
    assert.doesNotThrow(() => parseRouting(acme()));
    assert.deepStrictEqual(secretKeyPaths(acme()), []);
  });
  it('a route with both agent and agents, no agent, a bad from_rule or a non-address key', () => {
    const bad = (route: unknown, key = 'x@acme.example') => () => parseRouting({ routes: { [key]: route } });
    assert.throws(bad({ agent: 'a', agents: ['b'] }), /not both/);
    assert.throws(bad({}), /no agent/);
    assert.throws(bad({ agents: [] }), /no agent/);
    assert.throws(bad({ agent: 'a', from_rules: [{ from: 'not an address', agent: 'b' }] }), /address or @domain/);
    assert.throws(bad({ agent: 'a', from_rules: [{ from: 'a@b.example' }] }), /no agent/);
    assert.throws(bad({ agent: 'a', urgent: 'yes' }), /urgent/);
    assert.throws(bad({ agent: 'a' }, 'not-an-address'), /not an email address/);
  });
});

describe('routing.yaml schema: the imap section is refused whole', () => {
  const imapError = (mutate: (f: any) => void) => {
    const f = acme();
    mutate(f);
    const r = parseRouting(f);
    return r.imap!.error;
  };
  it('an unknown time zone', () => assert.match(imapError((f) => { f.imap.timezone = 'Mars/Olympus'; })!, /IANA/));
  it('a schedule shorter than 1m or without a unit', () => {
    assert.match(imapError((f) => { f.imap.schedules['fast-24x7'].every = '30s'; })!, /at least 1m/);
    assert.match(imapError((f) => { f.imap.schedules['fast-24x7'].every = '5'; })!, /at least 1m/);
  });
  it('bad business hours', () => {
    assert.match(imapError((f) => { f.imap.business_hours.days = ['funday']; })!, /day names/);
    assert.match(imapError((f) => { f.imap.business_hours.end = '07:00'; })!, /start before end/);
  });
  it('the hold list is not a list of names', () => assert.match(imapError((f) => { f.imap.hold = [3]; })!, /agent names/));
  it('negative control: the unchanged file has no imap error', () => assert.strictEqual(imapError(() => {}), null));
});

describe('routing.yaml schema: one bad mailbox does not stop the others', () => {
  const mailboxError = (mutate: (desk: any) => void) => {
    const f = acme();
    mutate(f.imap.mailboxes['acme-desk']);
    const r = parseRouting(f);
    assert.strictEqual(r.imap!.error, null);
    // The other mailbox still starts
    assert.deepStrictEqual(r.imap!.mailboxes.map((m) => m.name), ['acme-billing']);
    return r.imap!.mailboxErrors['acme-desk'];
  };
  it('an alias in two groups', () => {
    assert.match(mailboxError((d) => { d.groups.sales.aliases.push('support@acme.example'); }), /alias support@acme.example is in two groups \(urgent, sales\)/);
  });
  it('an alias in two groups, differing only in case', () => {
    assert.match(mailboxError((d) => { d.groups.sales.aliases.push('SUPPORT@acme.example'); }), /in two groups/);
  });
  it('no default group, or two', () => {
    assert.match(mailboxError((d) => { delete d.groups.rest.default; }), /exactly one group must be default: true \(found 0\)/);
    assert.match(mailboxError((d) => { d.groups.sales.default = true; }), /found 2/);
  });
  it('an unknown schedule', () => assert.match(mailboxError((d) => { d.groups.sales.schedule = 'hourly'; }), /unknown schedule "hourly"/));
  it('an alias with no route and no tenant default', () => {
    const f = acme();
    delete f.defaults.acme;
    f.imap.mailboxes['acme-desk'].groups.sales.aliases.push('nobody@acme.example');
    const r = parseRouting(f);
    assert.match(r.imap!.mailboxErrors['acme-desk'], /alias nobody@acme.example has no route and tenant acme has no default/);
  });
  it('missing host, tenant or credential', () => {
    for (const k of ['host', 'tenant', 'credential']) {
      assert.match(mailboxError((d) => { delete d[k]; }), new RegExp(`${k} is required`));
    }
  });
  it('authserv_id is optional (G8): left out, null or blank, the mailbox starts with none; a non-string is refused', () => {
    const f = acme();
    delete f.imap.mailboxes['acme-desk'].authserv_id;
    const r = parseRouting(f);
    assert.strictEqual(r.imap!.mailboxErrors['acme-desk'], undefined);
    assert.strictEqual(r.imap!.mailboxes.find((m) => m.name === 'acme-desk')!.authservId, '');
    for (const blank of [null, '', ' ']) {
      const g = acme();
      g.imap.mailboxes['acme-desk'].authserv_id = blank;
      assert.strictEqual(parseRouting(g).imap!.mailboxes.find((m) => m.name === 'acme-desk')!.authservId, '', `blank ${JSON.stringify(blank)} is unset`);
    }
    assert.match(mailboxError((d) => { d.authserv_id = 5; }), /authserv_id is required/);
  });
  it('a bad spam mode, alert key or limit', () => {
    assert.match(mailboxError((d) => { d.spam.mode = 'read'; }), /spam.mode/);
    assert.match(mailboxError((d) => { d.alerts.spam = ['x']; }), /only bounce and complaint/);
    assert.match(mailboxError((d) => { d.max_fetch_bytes = -1; }), /max_fetch_bytes must be a positive whole number/);
    assert.match(mailboxError((d) => { d.max_spoofed_records = 0; }), /max_spoofed_records must be a positive whole number/);
  });
  it('max_spoofed_records: 5,000 unless set', () => {
    const r = parseRouting(acme());
    assert.strictEqual(r.imap!.mailboxes[0].limits.maxSpoofedRecords, 5000);
    const f = acme();
    f.imap.mailboxes['acme-desk'].max_spoofed_records = 200;
    assert.strictEqual(parseRouting(f).imap!.mailboxes.find((m) => m.name === 'acme-desk')!.limits.maxSpoofedRecords, 200);
  });
  it('a business-hours schedule without business_hours', () => {
    const f = acme();
    delete f.imap.business_hours;
    const r = parseRouting(f);
    assert.match(r.imap!.mailboxErrors['acme-desk'], /business_hours is not set/);
  });
  it('a missing credential stops only that mailbox', () => {
    const r = parseRouting(acme());
    const creds = parseMailboxCredentials({ 'acme-desk': { username: 'desk@acme.example', app_password: 'pw' }, broken: { username: 'x' } });
    assert.deepStrictEqual(Object.keys(creds), ['acme-desk']);
    requireCredentials(r.imap!, creds);
    assert.deepStrictEqual(r.imap!.mailboxes.map((m) => m.name), ['acme-desk']);
    assert.match(r.imap!.mailboxErrors['acme-billing'], /credential "acme-billing" is not in the credentials file/);
  });
});

describe('small parsers', () => {
  it('durations', () => {
    assert.strictEqual(parseDuration('5m'), 300_000);
    assert.strictEqual(parseDuration('1h'), 3_600_000);
    assert.strictEqual(parseDuration('0m'), null);
    assert.strictEqual(parseDuration('5s'), null);
    assert.strictEqual(parseDuration(undefined), null);
  });
  it('MAIL_IMAP_MODE: default off, only off|shadow|live', () => {
    assert.strictEqual(parseMailMode(undefined, 'MAIL_IMAP_MODE'), 'off');
    assert.strictEqual(parseMailMode('', 'MAIL_IMAP_MODE'), 'off');
    assert.strictEqual(parseMailMode('Shadow', 'MAIL_IMAP_MODE'), 'shadow');
    assert.strictEqual(parseMailMode('live', 'MAIL_IMAP_MODE'), 'live');
    assert.throws(() => parseMailMode('on', 'MAIL_IMAP_MODE'), /off, shadow or live/);
  });
});

describe('routing.yaml schema: per-sender rules (urgent_rules, full_body_senders)', () => {
  it('reads urgent_rules and full_body_senders', () => {
    const f = acme();
    f.routes['alerts@acme.example'] = { agent: 'acme-ops', urgent_rules: [{ from: '@Monitor.Example', subject_prefix: '[ALERT', max_per_hour: 5 }] };
    f.imap.mailboxes['acme-desk'].full_body_senders = ['Forms@acme.example'];
    const r = parseRouting(f);
    assert.deepStrictEqual(r.routes['alerts@acme.example'].urgentRules, [{ from: '@monitor.example', subjectPrefix: '[alert', maxPerHour: 5 }]);
    assert.deepStrictEqual(r.routes['sales@acme.example'].urgentRules, []);
    assert.deepStrictEqual(r.imap!.mailboxes.find((m) => m.name === 'acme-desk')!.fullBodySenders, ['forms@acme.example']);
  });
  it('an urgent rule without a cap, prefix or valid sender, or with an unknown key, refuses the file', () => {
    for (const rule of [
      { from: '@monitor.example', subject_prefix: '[ALERT' },
      { from: '@monitor.example', subject_prefix: '[ALERT', max_per_hour: 0 },
      { from: '@monitor.example', max_per_hour: 5 },
      { from: 'monitor', subject_prefix: '[ALERT', max_per_hour: 5 },
      { from: '@monitor.example', subject_prefix: '[ALERT', max_per_hour: 5, priority: 'high' },
    ]) {
      const f = acme();
      f.routes['alerts@acme.example'] = { agent: 'acme-ops', urgent_rules: [rule] };
      assert.throws(() => parseRouting(f), ConfigError, JSON.stringify(rule));
    }
  });
  it('a bad full_body_senders entry stops that mailbox', () => {
    const f = acme();
    f.imap.mailboxes['acme-desk'].full_body_senders = ['forms'];
    assert.match(parseRouting(f).imap!.mailboxErrors['acme-desk'], /full_body_senders\[0\]/);
  });
});

describe('routing.yaml schema: timers and heartbeat (spec 3.6, 3.13)', () => {
  const withTimers = (timers: unknown, heartbeat?: unknown) => {
    const r = acme();
    r.imap.timers = timers;
    if (heartbeat !== undefined) r.imap.heartbeat = heartbeat;
    return r;
  };
  const full = {
    watchdog: { ack_within: '15m', escalate_to: ['acme-desk', 'acme-ops'], poll_stale_after: 3, cursor_stuck_after: 4 },
    postmaster_digest: { at: '07:30', to: 'acme-postmaster' },
    sent_report: { day: 'mon', at: '08:00', to: 'acme-ops' },
  };

  it('a full timers and heartbeat section is read', () => {
    const r = parseRouting(withTimers(full, { every: '5m', healthy_poll_within: '15m' }));
    assert.deepStrictEqual(r.timers, {
      watchdog: { ackWithinMs: 15 * 60_000, escalateTo: ['acme-desk', 'acme-ops'], pollStaleAfter: 3, cursorStuckAfter: 4 },
      digest: { atMin: 7 * 60 + 30, to: 'acme-postmaster' },
      sentReport: { day: 1, atMin: 8 * 60, to: 'acme-ops' },
    });
    assert.deepStrictEqual(r.heartbeat, { everyMs: 5 * 60_000, healthyWithinMs: 15 * 60_000 });
  });

  it('defaults: ack_within 15m, 3 ticks, heartbeat 5m / 15m; no section means no timers', () => {
    const r = parseRouting(withTimers({ watchdog: { escalate_to: ['acme-ops'] } }, {}));
    assert.deepStrictEqual(r.timers!.watchdog, { ackWithinMs: 15 * 60_000, escalateTo: ['acme-ops'], pollStaleAfter: 3, cursorStuckAfter: 3 });
    assert.deepStrictEqual(r.heartbeat, { everyMs: 5 * 60_000, healthyWithinMs: 15 * 60_000 });
    const none = parseRouting(acme());
    assert.strictEqual(none.timers, undefined);
    assert.strictEqual(none.heartbeat, undefined);
  });

  it('every bad timers or heartbeat value refuses the imap section (IMAP and SMTP stop; the process stays up), with its path', () => {
    const cases: Array<[unknown, unknown, RegExp]> = [
      [{ watchdog: { escalate_to: [] } }, undefined, /imap\.timers\.watchdog\.escalate_to is required/],
      [{ watchdog: {} }, undefined, /imap\.timers\.watchdog\.escalate_to is required/],
      [{ watchdog: { escalate_to: ['ops'], ack_within: '30s' } }, undefined, /imap\.timers\.watchdog\.ack_within/],
      [{ watchdog: { escalate_to: ['ops'], poll_stale_after: 0 } }, undefined, /imap\.timers\.watchdog\.poll_stale_after/],
      [{ watchdog: { escalate_to: ['bad name!'] } }, undefined, /imap\.timers\.watchdog\.escalate_to/],
      [{ watchdog: { escalate_to: ['ops'], escalate: ['x'] } }, undefined, /imap\.timers\.watchdog: unknown key "escalate"/],
      [{ postmaster_digest: { at: '25:00', to: 'pm' } }, undefined, /imap\.timers\.postmaster_digest\.at/],
      [{ postmaster_digest: { at: '24:00', to: 'pm' } }, undefined, /imap\.timers\.postmaster_digest\.at/],
      [{ postmaster_digest: { at: '07:30' } }, undefined, /imap\.timers\.postmaster_digest\.to must be one agent name/],
      [{ postmaster_digest: { at: '07:30', to: ['a', 'b'] } }, undefined, /imap\.timers\.postmaster_digest\.to must be one agent name/],
      [{ sent_report: { day: 'someday', at: '08:00', to: 'ops' } }, undefined, /imap\.timers\.sent_report\.day/],
      [{ digest: {} }, undefined, /imap\.timers: unknown key "digest"/],
      ['daily', undefined, /imap\.timers must be a map/],
      [undefined, { every: '10s' }, /imap\.heartbeat\.every/],
      [undefined, { healthy_poll_within: 'soon' }, /imap\.heartbeat\.healthy_poll_within/],
      [undefined, { every: '5m', interval: '5m' }, /imap\.heartbeat: unknown key "interval"/],
    ];
    for (const [timers, heartbeat, re] of cases) {
      const r = acme();
      if (timers !== undefined) r.imap.timers = timers;
      if (heartbeat !== undefined) r.imap.heartbeat = heartbeat;
      const parsed = parseRouting(r);
      assert.match(parsed.imap!.error ?? '', re, `${JSON.stringify([timers, heartbeat])} should fail with ${re}`);
      assert.strictEqual(parsed.timers, undefined);
    }
  });

  it('a secret-looking key under timers or heartbeat refuses the file', () => {
    assert.throws(() => parseRouting(withTimers(undefined, { every: '5m', token: 'x' })), /secrets do not belong in the routing file/);
  });
});
