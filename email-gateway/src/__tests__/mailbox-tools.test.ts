import { describe, it, after, before } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import nodemailer from 'nodemailer';
import { SMTPServer } from 'smtp-server';
import { fakeImap, rawMail, TEST_CA } from './fake-imap.js';
import { checkMailbox, testSend, parseToolArgs, isToolCommand, failure } from '../mailbox-tools.js';
import { ensureSentCopy, SentCopyMailbox } from '../sent-copy.js';
import { setTransportFactoryForTests } from '../smtp.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const KEY = fs.readFileSync(path.join(here, 'fixtures', 'test-imap-key.pem'));
const PASS = 'CANARY-SECRET-0123456789';
const account = (port: number, password = PASS) => ({ host: 'localhost', port, username: 'desk@acme.example', password });
const AR = (body: string) => `mx.acme-provider.example; ${body}`;

describe('--check-mailbox (G6 a)', () => {
  it('reports folders, spam and Sent, UIDNEXT, authserv-ids, own-domain authentication and own-domain addresses, headers only', async () => {
    const srv = await fakeImap({
      pass: PASS,
      folders: {
        INBOX: {
          uidValidity: 7, uidNext: 50, messages: [
            { uid: 10, raw: rawMail({ to: 'sales@acme.example', cc: 'quotes@acme.example, buyer2@outside.example', ar: [AR('dmarc=pass header.from=outside.example')], body: 'CANARY-BODY-1' }) },
            { uid: 11, raw: rawMail({ to: 'Sales@Acme.Example', extra: ['Delivered-To: desk@acme.example'], ar: [AR('spf=pass smtp.mailfrom=outside.example')] }) },
            // Own-domain mail: one authenticated (aligned DMARC pass), one not
            { uid: 12, raw: rawMail({ from: 'ana@acme.example', to: 'support@acme.example', ar: [AR('dmarc=pass header.from=acme.example')] }) },
            { uid: 13, raw: rawMail({ from: 'bob@acme.example', to: 'support@acme.example', ar: ['other.example; dmarc=pass header.from=acme.example'] }) },
          ],
        },
        '[Gmail]/Spam': { uidValidity: 3, uidNext: 9, specialUse: '\\Junk', messages: [] },
        '[Gmail]/Sent Mail': { uidValidity: 4, specialUse: '\\Sent', messages: [] },
      },
    });
    try {
      const r = await checkMailbox({ account: account(srv.port), folder: 'INBOX', domain: 'acme.example', headers: 200 }, { ca: TEST_CA });
      assert.deepStrictEqual(r, {
        ok: true,
        folder: { path: 'INBOX', messages: 4, uidValidity: 7, uidNext: 50 },
        folders: ['INBOX', '[Gmail]/Sent Mail', '[Gmail]/Spam'],
        spam: { path: '[Gmail]/Spam', uidValidity: 3, uidNext: 9 },
        sent: { path: '[Gmail]/Sent Mail' },
        headersRead: 4,
        authservIds: [{ id: 'mx.acme-provider.example', mails: 3 }, { id: 'other.example', mails: 1 }],
        ownDomain: 'acme.example',
        ownDomainMail: { mails: 2, authenticated: 1, authservId: 'mx.acme-provider.example' },
        addresses: [
          { address: 'sales@acme.example', mails: 2 },
          { address: 'support@acme.example', mails: 2 },
          { address: 'desk@acme.example', mails: 1 },
          { address: 'quotes@acme.example', mails: 1 },
        ],
      });
      assert.deepStrictEqual(srv.violations, []);
      assert.ok(!srv.commands.some((c) => /BODY\.PEEK\[\]|BODY\.PEEK\[TEXT\]/.test(c)), 'no body read');
      assert.ok(!JSON.stringify(r).includes('outside.example'), 'no outside address');
    } finally {
      await srv.close();
    }
  });

  it('reads only the newest N headers', async () => {
    const messages = Array.from({ length: 5 }, (_, i) => ({ uid: i + 1, raw: rawMail({ to: `a${i}@acme.example` }) }));
    const srv = await fakeImap({ pass: PASS, folders: { INBOX: { uidValidity: 1, messages } } });
    try {
      const r = await checkMailbox({ account: account(srv.port), folder: 'INBOX', domain: 'acme.example', headers: 2 }, { ca: TEST_CA });
      assert.deepStrictEqual((r.addresses as Array<{ address: string }>).map((a) => a.address), ['a3@acme.example', 'a4@acme.example']);
      assert.strictEqual(r.spam, null);
    } finally {
      await srv.close();
    }
  });

  it('a refused password is login-refused, and the password is never in the answer', async () => {
    const srv = await fakeImap({ pass: 'right', folders: { INBOX: { uidValidity: 1, messages: [] } } });
    try {
      const r = await checkMailbox({ account: account(srv.port), folder: 'INBOX', domain: 'acme.example', headers: 200 }, { ca: TEST_CA });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.error, 'login-refused');
      assert.ok(!JSON.stringify(r).includes(PASS));
    } finally {
      await srv.close();
    }
  });

  it('an unknown certificate is a tls-error, a missing folder folder-missing', async () => {
    const srv = await fakeImap({ pass: PASS, folders: { INBOX: { uidValidity: 1, messages: [] } } });
    try {
      assert.strictEqual((await checkMailbox({ account: account(srv.port), folder: 'INBOX', domain: 'acme.example', headers: 1 })).error, 'tls-error');
      assert.strictEqual((await checkMailbox({ account: account(srv.port), folder: 'Nope', domain: 'acme.example', headers: 1 }, { ca: TEST_CA })).error, 'folder-missing');
    } finally {
      await srv.close();
    }
  });

  it('error codes for the page', () => {
    assert.strictEqual(failure(Object.assign(new Error('x'), { code: 'ENOTFOUND' }), PASS).error, 'network-error');
    assert.strictEqual(failure(new Error('[ALERT] Too many simultaneous connections'), PASS).error, 'too-many-connections');
    assert.strictEqual(failure(new Error(`bad ${PASS}`), PASS).message, 'bad ***');
  });
});

describe('the Sent copy (G12)', () => {
  const sentFolders = (messages: Array<{ uid: number; raw: Buffer }>) => ({
    INBOX: { uidValidity: 1, messages: [] },
    Sent: { uidValidity: 2, specialUse: '\\Sent', messages },
  });
  const raw = rawMail({ from: 'sales@acme.example', to: 'buyer@outside.example', messageId: '<m1@acme.example>' });

  it('a copy the provider saved is left alone: nothing appended', async () => {
    const srv = await fakeImap({ pass: PASS, appendable: true, folders: sentFolders([{ uid: 1, raw }]) });
    const c = new SentCopyMailbox(account(srv.port), { ca: TEST_CA });
    try {
      await c.connect();
      assert.strictEqual(await ensureSentCopy(c, async () => raw, '<m1@acme.example>', { recheckMs: 0 }), 'provider');
      assert.deepStrictEqual(srv.appended, []);
    } finally {
      await c.close();
      await srv.close();
    }
  });

  it('a copy that shows up by the second look is left alone', async () => {
    const srv = await fakeImap({ pass: PASS, appendable: true, folders: sentFolders([]) });
    const c = new SentCopyMailbox(account(srv.port), { ca: TEST_CA });
    try {
      await c.connect();
      const late = async () => { srv.folders.Sent.messages.push({ uid: 1, raw }); };
      assert.strictEqual(await ensureSentCopy(c, async () => raw, '<m1@acme.example>', { sleep: late }), 'provider');
      assert.deepStrictEqual(srv.appended, []);
    } finally {
      await c.close();
      await srv.close();
    }
  });

  it('a missing copy is appended once, to the \\Sent folder, as \\Seen; nothing else is written', async () => {
    const srv = await fakeImap({ pass: PASS, appendable: true, folders: sentFolders([]) });
    const c = new SentCopyMailbox(account(srv.port), { ca: TEST_CA });
    try {
      await c.connect();
      assert.strictEqual(await ensureSentCopy(c, async () => raw, '<m1@acme.example>', { recheckMs: 0 }), 'appended');
      assert.strictEqual(srv.appended.length, 1);
      assert.strictEqual(srv.appended[0].folder, 'Sent');
      assert.match(srv.appended[0].flags, /\\Seen/);
      assert.ok(srv.appended[0].raw.equals(raw));
      // Asked again (a resend with the same Message-ID): the copy is there now
      assert.strictEqual(await ensureSentCopy(c, async () => raw, '<m1@acme.example>', { recheckMs: 0 }), 'provider');
      assert.strictEqual(srv.appended.length, 1);
      assert.deepStrictEqual(srv.violations, []);
      assert.ok(!srv.commands.some((x) => /^(UID )?(STORE|COPY|MOVE|EXPUNGE|CREATE|DELETE|SELECT)\b/.test(x)));
    } finally {
      await c.close();
      await srv.close();
    }
  });

  it('no folder flagged \\Sent: no-sent-folder, and no folder is made', async () => {
    const srv = await fakeImap({ pass: PASS, appendable: true, folders: { INBOX: { uidValidity: 1, messages: [] } } });
    const c = new SentCopyMailbox(account(srv.port), { ca: TEST_CA });
    try {
      await c.connect();
      assert.strictEqual(await ensureSentCopy(c, async () => raw, '<m1@acme.example>', { recheckMs: 0 }), 'no-sent-folder');
      assert.deepStrictEqual(srv.appended, []);
      assert.deepStrictEqual(srv.violations, []);
    } finally {
      await c.close();
      await srv.close();
    }
  });
});

describe('--test-send (G6 c)', () => {
  let smtp: SMTPServer;
  let smtpPort = 0;
  let deliverTo: { messages: Array<{ uid: number; raw: Buffer }>; uidNext?: number } | null = null;
  let rewriteFrom: string | null = null;
  let received: string[] = [];

  before(async () => {
    smtp = new SMTPServer({
      secure: true, key: KEY, cert: TEST_CA, logger: false, authMethods: ['PLAIN', 'LOGIN'],
      onAuth(auth, _s, cb) {
        if (auth.username === 'desk@acme.example' && auth.password === PASS) return cb(null, { user: auth.username });
        cb(Object.assign(new Error('5.7.8 Username and Password not accepted'), { responseCode: 535 }));
      },
      onData(stream, _s, cb) {
        let raw = '';
        stream.on('data', (c: Buffer) => { raw += c.toString(); });
        stream.on('end', () => {
          received.push(raw);
          // A provider that rewrites From until the alias is set up (Gmail "Send mail as")
          const out = rewriteFrom ? raw.replace(/^From: .*$/m, `From: ${rewriteFrom}`) : raw;
          if (deliverTo) {
            const uid = Math.max(0, ...deliverTo.messages.map((m) => m.uid)) + 1;
            deliverTo.messages.push({ uid, raw: Buffer.from(out) });
          }
          cb();
        });
      },
    });
    smtp.on('error', () => {});
    await new Promise<void>((r) => smtp.listen(0, '127.0.0.1', () => r()));
    smtpPort = (smtp.server.address() as { port: number }).port;
    setTransportFactoryForTests((o) => nodemailer.createTransport({ ...o, tls: { ...o.tls, ca: TEST_CA, servername: 'localhost' } }));
  });
  after(async () => {
    setTransportFactoryForTests(null);
    await new Promise<void>((r) => smtp.close(() => r()));
  });

  const input = (imapPort: number, over: Record<string, unknown> = {}) => ({
    account: account(imapPort), smtp: { host: '127.0.0.1', port: smtpPort }, alias: 'sales@acme.example', to: 'desk@acme.example',
    fromName: 'Ana from Acme', signature: 'Ana · AI team member, Acme', folder: 'INBOX', waitMs: 2_000, ...over,
  });

  it('sends from the alias to the mailbox, finds it by Message-ID, and the provider\'s Sent copy is enough', async () => {
    const srv = await fakeImap({ pass: PASS, appendable: true, folders: { INBOX: { uidValidity: 1, messages: [] }, Sent: { uidValidity: 2, specialUse: '\\Sent', messages: [] } } });
    // Gmail: the sent mail lands in the inbox and in Sent
    deliverTo = srv.folders.INBOX; received = []; rewriteFrom = null;
    const origPush = srv.folders.INBOX.messages.push.bind(srv.folders.INBOX.messages);
    srv.folders.INBOX.messages.push = (...m) => { srv.folders.Sent.messages.push(...m); return origPush(...m); };
    try {
      const r = await testSend(input(srv.port), { ca: TEST_CA }, 50, 0);
      assert.strictEqual(r.ok, true);
      assert.deepStrictEqual(r.arrived, { found: true, folder: 'INBOX', from: 'sales@acme.example', fromName: 'Ana from Acme', fromIsAlias: true });
      assert.strictEqual(r.sentCopy, 'provider');
      assert.deepStrictEqual(srv.appended, []);
      assert.match(received[0], /^To: desk@acme\.example$/m);
      assert.match(received[0], /Ana · AI team member, Acme|Ana =C2=B7 AI team member, Acme/);
      assert.match(received[0], new RegExp(`^Message-ID: ${String(r.messageId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    } finally {
      await srv.close();
    }
  });

  it('a rewritten From is reported (Send must stay off), and a provider that keeps no copy gets one APPEND', async () => {
    const srv = await fakeImap({ pass: PASS, appendable: true, folders: { INBOX: { uidValidity: 1, messages: [] }, Sent: { uidValidity: 2, specialUse: '\\Sent', messages: [] } } });
    deliverTo = srv.folders.INBOX; received = []; rewriteFrom = 'desk@acme.example';
    try {
      const r = await testSend(input(srv.port), { ca: TEST_CA }, 50, 0);
      assert.deepStrictEqual(r.arrived, { found: true, folder: 'INBOX', from: 'desk@acme.example', fromName: null, fromIsAlias: false });
      assert.strictEqual(r.sentCopy, 'appended');
      assert.strictEqual(srv.appended.length, 1);
      assert.deepStrictEqual(srv.violations, []);
    } finally {
      await srv.close();
    }
  });

  it('a mail that never arrives is found: false after the wait', async () => {
    const srv = await fakeImap({ pass: PASS, appendable: true, folders: { INBOX: { uidValidity: 1, messages: [] } } });
    deliverTo = null; received = []; rewriteFrom = null;
    try {
      const r = await testSend(input(srv.port, { waitMs: 200 }), { ca: TEST_CA }, 50, 0);
      assert.strictEqual(r.ok, true);
      assert.deepStrictEqual(r.arrived, { found: false, folder: null, from: null, fromName: null, fromIsAlias: false });
      assert.strictEqual(r.sentCopy, 'no-sent-folder');
    } finally {
      await srv.close();
    }
  });

  it('a refused SMTP login stops before any IMAP, without the password', async () => {
    const srv = await fakeImap({ pass: PASS, folders: { INBOX: { uidValidity: 1, messages: [] } } });
    try {
      const r = await testSend({ ...input(srv.port), account: account(srv.port, 'wrong-pass') }, { ca: TEST_CA }, 50, 0);
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.stage, 'smtp');
      assert.strictEqual(r.error, 'login-refused');
      assert.strictEqual(srv.logins, 0);
      assert.ok(!JSON.stringify(r).includes('wrong-pass'));
    } finally {
      await srv.close();
    }
  });
});

describe('one-shot command line', () => {
  const check = ['--check-mailbox', '--host', 'imap.example.com', '--user', 'desk@acme.example'];
  const send = ['--test-send', 'Sales@Acme.Example', '--host', 'imap.example.com', '--smtp-host', 'smtp.example.com', '--user', 'desk@acme.example'];

  it('is a one-shot only with one of its two flags', () => {
    assert.ok(isToolCommand(check));
    assert.ok(isToolCommand(send));
    assert.ok(!isToolCommand([]));
  });

  it('parses the check with defaults; the domain comes from the user', () => {
    assert.deepStrictEqual(parseToolArgs(check, 'pw'), {
      kind: 'check',
      input: { account: { host: 'imap.example.com', port: 993, username: 'desk@acme.example', password: 'pw' }, folder: 'INBOX', domain: 'acme.example', headers: 200 },
    });
  });

  it('parses the send; the mail goes to the mailbox itself by default', () => {
    const r = parseToolArgs([...send, '--from-name', 'Ana from Acme', '--wait-seconds', '30'], 'pw');
    assert.strictEqual(r.kind, 'send');
    assert.deepStrictEqual(r.input, {
      account: { host: 'imap.example.com', port: 993, username: 'desk@acme.example', password: 'pw' },
      smtp: { host: 'smtp.example.com', port: 465, security: 'tls' }, alias: 'sales@acme.example', to: 'desk@acme.example',
      fromName: 'Ana from Acme', signature: null, folder: 'INBOX', waitMs: 30_000,
    });
  });

  it('refuses what could go wrong', () => {
    for (const [argv, why] of [
      [check, /password goes on stdin/, ''],
      [[...check, '--test-send', 'a@acme.example'], /one of/],
      [[...check, '--smtp-host', 'x'], /unknown argument --smtp-host/],
      [[...check, '--port', '99999'], /--port must be/],
      [[...check, '--host', 'x'], /given twice/],
      [['--check-mailbox', '--host', 'imap.example.com; rm -rf /', '--user', 'u@acme.example'], /--host must be a host name/],
      [['--check-mailbox', '--host', 'imap.example.com', '--user', 'desk'], /--domain is required/],
      [[...send, '--from-name', 'Ana\r\nBcc: victim@outside.example'], /control character/],
      [[...send, '--to', 'victim@outside.example'], /unknown argument --to/],
      [['--test-send', 'a@acme.example', '--host', 'h.example', '--smtp-host', 's.example', '--user', 'desk'], /--user must be the mailbox address/],
      [['--test-send', 'not-an-address', '--host', 'h.example', '--smtp-host', 's.example', '--user', 'desk@acme.example'], /alias address/],
      [[...check, 'stray'], /unknown argument/],
    ] as Array<[string[], RegExp, string?]>) {
      assert.throws(() => parseToolArgs(argv, why.source.includes('stdin') ? '' : 'pw'), why, argv.join(' '));
    }
  });

  it('server.ts runs the command, prints one JSON line and exits, without starting the server', async () => {
    const srv = await fakeImap({ pass: PASS, folders: { INBOX: { uidValidity: 1, messages: [] } } });
    try {
      // Not spawnSync: the fake server in this process must keep answering
      const run = (args: string[], input: string) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const p = spawn(process.execPath, ['--import', 'tsx', path.join(here, '..', 'server.ts'), ...args], { env: { ...process.env, PORT: '1', ADMIN_TOKEN: '' } });
        let stdout = '';
        let stderr = '';
        p.stdout.on('data', (c) => { stdout += c; });
        p.stderr.on('data', (c) => { stderr += c; });
        p.on('close', (status) => resolve({ status, stdout, stderr }));
        p.stdin.end(input);
      });
      const usage = await run(['--check-mailbox', '--host', 'localhost'], PASS);
      assert.strictEqual(usage.status, 2);
      assert.deepStrictEqual(JSON.parse(usage.stdout), { ok: false, error: 'usage', message: '--user is required' });
      // The test certificate is not trusted outside the tests: a TLS error, and the password from stdin is not echoed
      const r = await run(['--check-mailbox', '--host', 'localhost', '--port', String(srv.port), '--user', 'desk@acme.example'], `${PASS}\n`);
      assert.strictEqual(r.status, 1);
      const out = JSON.parse(r.stdout);
      assert.strictEqual(out.error, 'tls-error');
      assert.ok(!r.stdout.includes(PASS) && !r.stderr.includes(PASS));
      assert.ok(!r.stdout.includes('Gateway ready'));
    } finally {
      await srv.close();
    }
  });
});
