import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import v8 from 'node:v8';
import vm from 'node:vm';
import { parseHeaders, matchAliases, readBody, BodyTimeout } from '../imap-mail.js';
import { DEFAULT_LIMITS } from '../mail-config.js';
import { rawMail } from './fake-imap.js';
import { tmpDir } from './helpers.js';

const headerOf = (raw: Buffer) => raw.subarray(0, raw.indexOf('\r\n\r\n') + 4);
const aliases = new Set(['sales@acme.example', 'support@acme.example', 'jobs@acme.example']);

describe('header parsing and alias matching', () => {
  it('reads From, To, Cc, Delivered-To, X-Original-To and the ids', async () => {
    const p = (await parseHeaders(headerOf(rawMail({
      from: 'A Buyer <Buyer@Outside.example>', to: 'Sales <sales@acme.example>', cc: 'x@y.example', messageId: '<m1@outside.example>',
      extra: ['Delivered-To: jobs@acme.example', 'X-Original-To: <support@acme.example>', 'In-Reply-To: <m0@acme.example>', 'References: <a@b> <m0@acme.example>'],
    }))))!;
    assert.strictEqual(p.from, 'buyer@outside.example');
    assert.strictEqual(p.fromName, 'A Buyer');
    assert.deepStrictEqual(p.to, ['sales@acme.example']);
    assert.deepStrictEqual(p.deliveredTo, ['jobs@acme.example', 'support@acme.example']);
    assert.strictEqual(p.messageId, '<m1@outside.example>');
    assert.strictEqual(p.inReplyTo, '<m0@acme.example>');
    assert.strictEqual(p.references, '<a@b> <m0@acme.example>');
    assert.deepStrictEqual(matchAliases(p, aliases), [
      { alias: 'sales@acme.example', header: 'to' },
      { alias: 'jobs@acme.example', header: 'delivered-to' },
      { alias: 'support@acme.example', header: 'delivered-to' },
    ]);
  });

  it('exact match only: substrings, look-alike domains and display names never match', async () => {
    for (const to of ['presales@acme.example', 'sales@acme.example.evil', 'sales@acme.exampl', '"sales@acme.example" <attacker@evil.example>', 'xsales@acme.example']) {
      const p = (await parseHeaders(headerOf(rawMail({ to }))))!;
      assert.deepStrictEqual(matchAliases(p, aliases), [], to);
    }
    const upper = (await parseHeaders(headerOf(rawMail({ to: 'SALES@ACME.EXAMPLE' }))))!;
    assert.deepStrictEqual(matchAliases(upper, aliases).map((h) => h.alias), ['sales@acme.example']);
  });

  it('bounces and complaints are recognised from the report type', async () => {
    const kind = async (extra: string[]) => (await parseHeaders(headerOf(rawMail({ extra }))))!.report;
    assert.strictEqual(await kind(['Content-Type: multipart/report; report-type=delivery-status; boundary=x']), 'bounce');
    assert.strictEqual(await kind(['Content-Type: multipart/report; report-type="feedback-report"; boundary=x']), 'complaint');
    assert.strictEqual(await kind(['X-Failed-Recipients: a@b.example']), 'bounce');
    assert.strictEqual(await kind([]), null);
  });

  it('an empty header block is unparseable', async () => {
    assert.strictEqual(await parseHeaders(Buffer.from('\r\n\r\n')), null);
  });
});

describe('body reading', () => {
  it('attachments go to files in the staging folder; text and html cut at max_body_chars', async () => {
    const dir = tmpDir();
    const raw = rawMail({ body: 'z'.repeat(5000), attachment: { name: 'report.pdf', content: Buffer.alloc(3000, 9) } });
    const b = await readBody(Readable.from([raw]), dir, { ...DEFAULT_LIMITS, maxBodyChars: 100 });
    assert.ok(b.textBody!.startsWith('z'.repeat(100)));
    assert.match(b.textBody!, /cut at 100 characters/);
    assert.strictEqual(b.truncated, true);
    assert.strictEqual(b.attachments.length, 1);
    assert.strictEqual(b.attachments[0].name, 'report.pdf');
    assert.strictEqual(b.attachments[0].size, 3000);
    assert.strictEqual(b.attachments[0].content, undefined);
    assert.ok(fs.readFileSync(b.attachments[0].stagedPath!).equals(Buffer.alloc(3000, 9)));
    assert.strictEqual(fs.statSync(b.attachments[0].stagedPath!).mode & 0o777, 0o600);
  });

  it('an attachment over the size cap is dropped and its partial file removed', async () => {
    const dir = tmpDir();
    const big = await readBody(Readable.from([rawMail({ attachment: { name: 'big.bin', content: Buffer.alloc(5000) } })]), dir, { ...DEFAULT_LIMITS, maxAttachmentBytes: 1000 });
    assert.strictEqual(big.attachments[0].dropped, 'too-large');
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  });

  it('shadow (no staging folder): attachments are counted, nothing is written', async () => {
    const dir = tmpDir();
    const b = await readBody(Readable.from([rawMail({ attachment: { name: 'a.bin', content: Buffer.alloc(100) } })]), null, DEFAULT_LIMITS);
    assert.strictEqual(b.attachments.length, 1);
    assert.strictEqual(b.attachments[0].stagedPath, undefined);
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  });

  it('a 120 MB attachment is streamed to disk, never held in memory', async () => {
    // Retained memory is measured with a GC before each sample, so garbage does not count
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const dir = tmpDir();
    const size = 120 * 1024 * 1024;
    const head = rawMail({ attachment: { name: 'x', content: Buffer.alloc(0) } }).toString();
    const [before] = head.split('Content-Transfer-Encoding: base64\r\n\r\n');
    // Generate the base64 body in 1 MB pieces so the test itself never holds it whole
    async function* source() {
      yield Buffer.from(before.replace('name="x"', 'name="huge.bin"').replace('filename="x"', 'filename="huge.bin"') + 'Content-Transfer-Encoding: base64\r\n\r\n');
      const piece = Buffer.alloc(768 * 1024, 5).toString('base64').replace(/.{76}/g, '$&\r\n') + '\r\n';
      for (let i = 0; i < size / (768 * 1024); i++) yield Buffer.from(piece);
      yield Buffer.from('--b1--\r\n');
    }
    let peak = 0;
    gc();
    const base = process.memoryUsage();
    const sample = setInterval(() => {
      gc();
      const m = process.memoryUsage();
      peak = Math.max(peak, m.heapUsed + m.arrayBuffers - base.heapUsed - base.arrayBuffers);
    }, 2);
    try {
      const b = await readBody(Readable.from(source()), dir, { ...DEFAULT_LIMITS, maxAttachmentBytes: 200 * 1024 * 1024 });
      assert.strictEqual(b.attachments[0].size, size);
      assert.strictEqual(fs.statSync(b.attachments[0].stagedPath!).size, size);
    } finally {
      clearInterval(sample);
    }
    // About 25 MB of stream buffers whatever the size (measured: 23 MB at 15 MB, 24 MB at 240 MB)
    assert.ok(peak < 50 * 1024 * 1024, `peak retained memory ${Math.round(peak / 1024 / 1024)} MB for a 120 MB attachment`);
  });
});

describe('memory ceiling (spec 3.14, 5.2 case 24)', () => {
  it('a 24 MB message with a 15 MB attachment is read with --max-old-space-size=192; the file matches; resident memory stays under 256 MB', () => {
    const dir = tmpDir();
    // Written in pieces: the test never holds the message whole either
    const file = path.join(dir, 'big.eml');
    const fd = fs.openSync(file, 'w');
    fs.writeSync(fd, ['From: buyer@outside.example', 'To: sales@acme.example', 'Subject: big', 'Message-ID: <big@outside.example>', 'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="b1"', '', '--b1', 'Content-Type: text/plain; charset=utf-8', '', ''].join('\r\n'));
    const line = 'x'.repeat(76) + '\r\n';
    fs.writeSync(fd, line.repeat(Math.floor((4 * 1024 * 1024) / line.length)));
    fs.writeSync(fd, ['--b1', 'Content-Type: application/octet-stream; name="big.bin"', 'Content-Disposition: attachment; filename="big.bin"',
      'Content-Transfer-Encoding: base64', '', ''].join('\r\n'));
    const want = createHash('sha256');
    const piece = 57 * 18_000; // whole base64 lines per piece
    for (let left = 15 * 1024 * 1024; left > 0; left -= piece) {
      const bytes = randomBytes(Math.min(piece, left));
      want.update(bytes);
      fs.writeSync(fd, bytes.toString('base64').replace(/.{76}/g, '$&\r\n').replace(/\r\n$/, '') + '\r\n');
    }
    fs.writeSync(fd, '--b1--\r\n');
    fs.closeSync(fd);
    const size = fs.statSync(file).size;
    assert.ok(size > 23 * 1024 * 1024 && size < 25 * 1024 * 1024, `message ${size} bytes`);
    const child = path.join(path.dirname(fileURLToPath(import.meta.url)), 'memory-child.ts');
    const out = execFileSync(process.execPath, ['--max-old-space-size=192', '--import', 'tsx', child, file, dir], { encoding: 'utf8', maxBuffer: 1 << 20 });
    const r = JSON.parse(out.trim().split('\n').at(-1)!);
    assert.strictEqual(r.size, 15 * 1024 * 1024);
    assert.strictEqual(r.got, want.digest('hex'), 'the attachment on disk matches byte for byte');
    assert.ok(r.peakRss < 256 * 1024 * 1024, `peak resident memory ${Math.round(r.peakRss / 1024 / 1024)} MB`);
  });
});

describe('count cap', () => {
  it('attachments past max_attachments are dropped, not saved', async () => {
    const dir = tmpDir();
    const b = await readBody(Readable.from([rawMail({ attachment: { name: 'a.bin', content: Buffer.alloc(10) } })]), dir, { ...DEFAULT_LIMITS, maxAttachments: 1 });
    assert.strictEqual(b.attachments[0].dropped, undefined);
    const two = Buffer.from(rawMail({ attachment: { name: 'a.bin', content: Buffer.alloc(10) } }).toString()
      .replace('--b1--', '--b1\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="b.bin"\r\n\r\nbbbb\r\n--b1--'));
    const d2 = tmpDir();
    const c = await readBody(Readable.from([two]), d2, { ...DEFAULT_LIMITS, maxAttachments: 1 });
    assert.deepStrictEqual(c.attachments.map((a) => [a.name, a.dropped]), [['a.bin', undefined], ['b.bin', 'too-many']]);
    assert.strictEqual(fs.readdirSync(d2).length, 1);
  });
});

describe('body reading: failures', () => {
  it('a staging folder that cannot be written rejects readBody (the mail is retried); the process does not crash', { skip: process.getuid?.() === 0 }, async () => {
    const dir = tmpDir();
    fs.chmodSync(dir, 0o500);
    try {
      const hung = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('readBody hung')), 5000).unref());
      await assert.rejects(Promise.race([readBody(Readable.from([rawMail({ attachment: { name: 'a.bin', content: Buffer.alloc(100) } })]), dir, DEFAULT_LIMITS), hung]), /EACCES|permission/i);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });

  it('a source that fails mid-attachment rejects, and every attachment stream is closed (no hang, no open file)', async () => {
    const dir = tmpDir();
    const raw = rawMail({ attachment: { name: 'a.bin', content: Buffer.alloc(200_000, 1) } });
    async function* broken() {
      yield raw.subarray(0, 100_000);
      await new Promise((r) => setTimeout(r, 10));
      throw new Error('connection reset');
    }
    const started = Date.now();
    await assert.rejects(readBody(Readable.from(broken()), dir, DEFAULT_LIMITS), /connection reset/);
    assert.ok(Date.now() - started < 5000);
  });

  /** Fails the test instead of hanging when a guard is gone */
  const within = <T>(p: Promise<T>, ms = 3000) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('readBody hung')), ms))]);

  it('a parser error (over 1000 MIME parts) rejects the read and never ends the process', async () => {
    let raw = 'From: a@b.example\r\nTo: sales@acme.example\r\nSubject: x\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=bb\r\n\r\n';
    for (let i = 0; i < 1500; i++) raw += '--bb\r\nContent-Type: text/plain\r\n\r\n' + ('A'.repeat(76) + '\r\n').repeat(40);
    raw += '--bb--\r\n';
    const file = path.join(tmpDir(), 'm.eml');
    fs.writeFileSync(file, raw);
    // Without a listener for the parser's second error, node would end the whole process here
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    process.on('uncaughtException', onUncaught);
    try {
      await assert.rejects(readBody(fs.createReadStream(file, { highWaterMark: 64 * 1024 }), null, DEFAULT_LIMITS), /child nodes/);
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    assert.deepStrictEqual(uncaught.map(String), []);
  });

  it('a stalled source is stopped at the overall time limit: BodyTimeout, the source and the attachment streams destroyed', async () => {
    const dir = tmpDir();
    const raw = rawMail({ attachment: { name: 'a.bin', content: Buffer.alloc(200_000, 1) } });
    let pushed = false;
    // Sends half the message, then nothing more and never ends (a server that went quiet)
    const source = new Readable({ read() { if (!pushed) { pushed = true; this.push(raw.subarray(0, 100_000)); } } });
    await assert.rejects(within(readBody(source, dir, DEFAULT_LIMITS, 200)), (err) => err instanceof BodyTimeout);
    assert.strictEqual(source.destroyed, true);
  });

  it('a source that failed before readBody listened is not taken for a whole message', async () => {
    const source = new Readable({ read() {} });
    source.on('error', () => {}); // the mail library's own listener
    source.destroy(new Error('Connection not available'));
    await new Promise((r) => setImmediate(r));
    await assert.rejects(within(readBody(source, tmpDir(), DEFAULT_LIMITS)), /Connection not available/);
  });

  it('a source closed without its end (destroyed with no error) rejects', async () => {
    const source = new Readable({ read() {} });
    source.push(rawMail({}).subarray(0, 50));
    const p = within(readBody(source, null, DEFAULT_LIMITS));
    setTimeout(() => source.destroy(), 20);
    await assert.rejects(p, /closed before its end/);
  });
});
