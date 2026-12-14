import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spamSignals, shouldDropSpam, parseSpamDropScore, InboundDedupStore } from '../inbound-guard.js';

function tmpFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'email-dedup-')), '.inbound-dedup.json');
}

describe('spamSignals', () => {
  it('puts the Mandrill spam score and SPF/DKIM/DMARC into the security context', () => {
    const msg = { from_email: 'someone@example.com', spam_report: { score: 4.2, matched_rules: [] } };
    const s = spamSignals(msg, { spf: 'pass', dkim: { valid: true }, dmarc: 'fail' });
    assert.deepStrictEqual(s, { spam_score: 4.2, auth: { spf: 'pass', dkim: true, dmarc: 'fail' } });
  });
  it('gives null when Mandrill sent no score or DKIM result', () => {
    const s = spamSignals({}, {});
    assert.deepStrictEqual(s, { spam_score: null, auth: { spf: 'none', dkim: null, dmarc: 'none' } });
    assert.strictEqual(spamSignals({ spam_report: { score: 'high' } }, {}).spam_score, null);
  });
});

describe('spam drop', () => {
  it('never drops when EMAIL_SPAM_DROP_SCORE is unset', () => {
    const threshold = parseSpamDropScore(undefined);
    assert.strictEqual(threshold, null);
    assert.strictEqual(shouldDropSpam(99, threshold), false);
    assert.strictEqual(parseSpamDropScore(''), null);
    assert.strictEqual(parseSpamDropScore('abc'), null);
  });
  it('drops at and above the threshold, not below or without a score', () => {
    const threshold = parseSpamDropScore('5');
    assert.strictEqual(shouldDropSpam(5, threshold), true);
    assert.strictEqual(shouldDropSpam(7.5, threshold), true);
    assert.strictEqual(shouldDropSpam(4.9, threshold), false);
    assert.strictEqual(shouldDropSpam(null, threshold), false);
  });
});

describe('InboundDedupStore', () => {
  it('skips a duplicate id while the first is in flight and after it is done', () => {
    const store = new InboundDedupStore(tmpFile());
    assert.strictEqual(store.claim('evt-1'), true);
    assert.strictEqual(store.claim('evt-1'), false, 'in flight');
    store.markDone('evt-1');
    assert.strictEqual(store.claim('evt-1'), false, 'done');
    assert.strictEqual(store.claim('evt-2'), true);
  });
  it('lets the retry through after a failed forward', () => {
    const store = new InboundDedupStore(tmpFile());
    assert.strictEqual(store.claim('evt-1'), true);
    store.release('evt-1');
    assert.strictEqual(store.claim('evt-1'), true);
  });
  it('survives a reload; in-flight ids do not', () => {
    const file = tmpFile();
    const first = new InboundDedupStore(file);
    first.claim('evt-done');
    first.markDone('evt-done');
    first.claim('evt-pending');
    const reloaded = new InboundDedupStore(file);
    assert.strictEqual(reloaded.claim('evt-done'), false);
    assert.strictEqual(reloaded.claim('evt-pending'), true);
    assert.ok(!fs.existsSync(`${file}.tmp`));
  });
  it('prunes ids older than the TTL on load and save', () => {
    const file = tmpFile();
    const old = Date.now() - 25 * 60 * 60 * 1000;
    fs.writeFileSync(file, JSON.stringify({ 'evt-old': old, 'evt-new': Date.now() }));
    const store = new InboundDedupStore(file);
    assert.strictEqual(store.has('evt-old'), false);
    assert.strictEqual(store.has('evt-new'), true);
    store.claim('evt-3');
    store.markDone('evt-3');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepStrictEqual(Object.keys(saved).sort(), ['evt-3', 'evt-new']);
  });
  it('expires a done id after the TTL', async () => {
    const store = new InboundDedupStore(tmpFile(), 20);
    store.claim('evt-1');
    store.markDone('evt-1');
    assert.strictEqual(store.claim('evt-1'), false);
    await new Promise(r => setTimeout(r, 40));
    assert.strictEqual(store.claim('evt-1'), true);
  });
});

describe('Mandrill webhook check (no unchecked post)', () => {
  it('an empty or missing key, a missing or wrong signature: refused; the right one: ok', async () => {
    const { checkWebhook } = await import('../inbound-guard.js');
    const crypto = await import('node:crypto');
    const url = 'https://email.acme.example.com/inbound';
    const params = { mandrill_events: '[]' };
    const sig = crypto.createHmac('sha1', 'k1').update(url + 'mandrill_events[]').digest('base64');
    assert.strictEqual(checkWebhook('', url, params, sig), 'no webhook key');
    assert.strictEqual(checkWebhook(undefined, url, params, sig), 'no webhook key');
    assert.strictEqual(checkWebhook('k1', url, params, undefined), 'no signature');
    assert.strictEqual(checkWebhook('k1', url, params, 'AAAA'), 'bad signature');
    assert.strictEqual(checkWebhook('k1', url, params, sig), 'ok');
  });
});
