import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import { Heartbeat, heartbeatUrl } from '../heartbeat.js';
import { parsePlatform } from '../mail-config.js';
import { fakePlatform, platformFor, PLATFORM_CA as CERT, PLATFORM_TOKEN as TOKEN } from './fake-platform.js';

const T0 = Date.parse('2026-12-14T15:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000);

describe('platform heartbeat (spec 3.13)', () => {
  const closers: Array<() => Promise<void>> = [];
  after(async () => { for (const c of closers) await c(); });

  it('POSTs with the bearer token and no body, to the encoded company id under the configured prefix, every 5 minutes while healthy', async () => {
    const p = await fakePlatform();
    closers.push(p.close);
    const hb = new Heartbeat({ platform: platformFor(`${p.url}/internal/v1/`, 'acme co/1'), everyMs: 5 * 60_000, ca: CERT, log: () => {} });
    await hb.tick(at(0), true);
    await hb.tick(at(4.9), true);
    await hb.tick(at(5), true);
    assert.strictEqual(p.beats.length, 2, 'one beat per 5 minutes');
    for (const b of p.beats) {
      assert.strictEqual(b.method, 'POST');
      assert.strictEqual(b.url, '/internal/v1/companies/acme%20co%2F1/gateway-heartbeat');
      assert.strictEqual(b.auth, `Bearer ${TOKEN}`);
      assert.strictEqual(b.body, '');
    }
    assert.deepStrictEqual(hb.last, { at: at(5).toISOString(), status: 204 });
  });

  it('is not sent while the gateway is not healthy', async () => {
    const p = await fakePlatform();
    closers.push(p.close);
    const hb = new Heartbeat({ platform: platformFor(p.url), everyMs: 5 * 60_000, ca: CERT, log: () => {} });
    for (let m = 0; m <= 30; m += 5) await hb.tick(at(m), false);
    assert.strictEqual(p.beats.length, 0);
    await hb.tick(at(31), true);
    assert.strictEqual(p.beats.length, 1, 'it beats again once healthy');
  });

  it('a 403 is logged once as a configuration error, with no token in the line, and it keeps trying at the normal rate', async () => {
    const p = await fakePlatform(() => 403);
    closers.push(p.close);
    const logs: string[] = [];
    const hb = new Heartbeat({ platform: platformFor(p.url), everyMs: 5 * 60_000, ca: CERT, log: (l) => logs.push(l) });
    for (let m = 0; m <= 20; m += 5) await hb.tick(at(m), true);
    assert.strictEqual(p.beats.length, 5);
    assert.strictEqual(logs.filter((l) => l.includes('403')).length, 1, logs.join('\n'));
    assert.match(logs[0], /CONFIG ERROR/);
    assert.ok(!logs.join('\n').includes(TOKEN));
    assert.strictEqual(hb.last?.status, 403);
  });

  it('a platform that is down is logged once per outage, never with the token', async () => {
    const p = await fakePlatform();
    await p.close();
    const logs: string[] = [];
    const hb = new Heartbeat({ platform: platformFor(p.url), everyMs: 5 * 60_000, ca: CERT, log: (l) => logs.push(l) });
    for (let m = 0; m <= 15; m += 5) await hb.tick(at(m), true);
    assert.strictEqual(logs.length, 1, logs.join('\n'));
    assert.strictEqual(hb.last?.status, null);
    assert.ok(!logs.join('\n').includes(TOKEN));
  });

  it('HTTPS only: an http PLATFORM_URL is refused at load, and the sender never speaks plain HTTP', async () => {
    assert.match(parsePlatform('http://platform.example/internal/v1', 'acme-co', TOKEN).error!, /PLATFORM_URL: must be https/);
    const plain = await fakePlatform(() => 204, false);
    closers.push(plain.close);
    const hb = new Heartbeat({ platform: platformFor(plain.url), everyMs: 5 * 60_000, log: () => {} });
    await hb.tick(at(0), true);
    assert.strictEqual(plain.beats.length, 0);
  });

  it('the server certificate is checked: an unknown CA gets no beat (and no token)', async () => {
    const p = await fakePlatform();
    closers.push(p.close);
    const hb = new Heartbeat({ platform: platformFor(p.url), everyMs: 5 * 60_000, log: () => {} });
    await hb.tick(at(0), true);
    assert.strictEqual(p.beats.length, 0);
    assert.strictEqual(hb.last?.status, null);
  });
});

describe('platform settings (PLATFORM_URL, COMPANY_ID, platform.gateway_token)', () => {
  it('unset PLATFORM_URL: no heartbeat, no error', () => {
    assert.deepStrictEqual(parsePlatform(undefined, undefined, undefined), { platform: null, error: null });
  });
  it('a full setting is taken; the URL keeps its path prefix', () => {
    const { platform, error } = parsePlatform('https://platform.example/internal/v1/', 'acme-co', TOKEN);
    assert.strictEqual(error, null);
    assert.strictEqual(heartbeatUrl(platform!), 'https://platform.example/internal/v1/companies/acme-co/gateway-heartbeat');
  });
  it('each missing or bad value is an error by key name, never with a value', () => {
    const cases: Array<[string | undefined, string | undefined, unknown, RegExp]> = [
      ['not a url', 'acme-co', TOKEN, /^PLATFORM_URL: not a URL$/],
      ['http://platform.example', 'acme-co', TOKEN, /^PLATFORM_URL: must be https/],
      ['https://user:pw@platform.example', 'acme-co', TOKEN, /^PLATFORM_URL: no credentials/],
      ['https://platform.example?x=1', 'acme-co', TOKEN, /^PLATFORM_URL: no credentials, query/],
      ['https://platform.example', '', TOKEN, /^COMPANY_ID: required/],
      ['https://platform.example', 'acme-co', undefined, /^platform\.gateway_token: required/],
      ['https://platform.example', 'acme-co', '  ', /^platform\.gateway_token: required/],
    ];
    for (const [u, c, t, re] of cases) {
      const r = parsePlatform(u, c, t);
      assert.strictEqual(r.platform, null);
      assert.match(r.error!, re);
      assert.ok(!r.error!.includes(TOKEN) && !r.error!.includes('pw'));
    }
  });
});
