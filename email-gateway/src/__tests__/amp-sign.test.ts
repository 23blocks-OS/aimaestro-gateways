import { describe, it } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalStringify, fetchRoute, omitNulls, signRoute } from '../amp-sign.js';

// A copy of AI Maestro's check (agents-web lib/amp-trust.ts, lib/amp-canonical-json.ts,
// lib/amp-keys.ts verifySignature), so a canonical-string mismatch fails here.
function maestroCanonical(key: string, value: unknown): string | undefined {
  if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    value = (value as { toJSON: (k: string) => unknown }).toJSON(key);
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((v, i) => maestroCanonical(String(i), v) ?? 'null').join(',') + ']';
  const obj = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const k of Object.keys(obj).sort()) {
    const v = maestroCanonical(k, obj[k]);
    if (v !== undefined) parts.push(JSON.stringify(k) + ':' + v);
  }
  return '{' + parts.join(',') + '}';
}
interface RouteBody { to: string; subject: string; priority?: string; in_reply_to?: string; signature: string; payload: unknown }
function maestroVerify(body: RouteBody, from: string, publicKeyHex: string): boolean {
  const payloadHash = crypto.createHash('sha256').update(maestroCanonical('', body.payload) as string).digest('base64');
  const message = [from, body.to, body.subject, body.priority || 'normal', body.in_reply_to || '', payloadHash].join('|');
  const header = Buffer.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);
  const publicKey = crypto.createPublicKey({ key: Buffer.concat([header, Buffer.from(publicKeyHex, 'hex')]), format: 'der', type: 'spki' });
  return crypto.verify(null, Buffer.from(message), publicKey, Buffer.from(body.signature, 'base64'));
}

function agentDir(address?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-sign-'));
  const inboxDir = path.join(dir, 'messages', 'inbox');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'keys'));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(dir, 'keys', 'private.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
  if (address) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ address }));
  const publicHex = (publicKey.export({ type: 'spki', format: 'der' }) as Buffer).subarray(-32).toString('hex');
  return { inboxDir, publicHex };
}

const request = {
  to: 'support@acme.aimaestro.local',
  subject: 'Message from Ana\twith a tab, ñ and a | pipe',
  payload: { type: 'request', message: 'hi', context: { z: 1, a: { y: [3, { b: 2, a: 1 }], x: null }, skip: undefined } },
};

describe('canonicalStringify', () => {
  it('matches AMP spec vector hash-004: integer-like keys sort as strings', () => {
    const payload = { '2': 1, '10': 1 };
    assert.strictEqual(canonicalStringify(payload), '{"10":1,"2":1}');
    assert.strictEqual(crypto.createHash('sha256').update(canonicalStringify(payload)).digest('base64'), '+2UpMfTUVtSqTx2vvIu+Zs49wGJ+5U5b44ziVuotxLs=');
  });

  it('writes what JSON.stringify writes for other values', () => {
    const value = { s: 'a"\\\n\u0001ñ', u: undefined, f: () => 1, d: new Date(0), arr: [undefined, 1.5, -0, NaN], n: null };
    assert.strictEqual(canonicalStringify(value), '{"arr":[null,1.5,0,null],"d":"1970-01-01T00:00:00.000Z","n":null,"s":"a\\"\\\\\\n\\u0001ñ"}');
  });
});

describe('signRoute', () => {
  it('signs what AI Maestro verifies, after the JSON round trip', () => {
    const { inboxDir, publicHex } = agentDir('bridge@acme.aimaestro.local');
    const signed = signRoute(request, { agentAddress: 'ignored@default.aimaestro.local', inboxDir });
    const body = JSON.parse(JSON.stringify(signed));
    assert.ok(maestroVerify(body, 'bridge@acme.aimaestro.local', publicHex));
    assert.ok(!maestroVerify({ ...body, subject: body.subject + ' ' }, 'bridge@acme.aimaestro.local', publicHex));
    assert.ok(!maestroVerify({ ...body, priority: 'urgent' }, 'bridge@acme.aimaestro.local', publicHex));
  });

  it('covers priority and in_reply_to when set', () => {
    const { inboxDir, publicHex } = agentDir();
    const req = { ...request, priority: 'low', in_reply_to: 'msg_123' };
    const body = JSON.parse(JSON.stringify(signRoute(req, { agentAddress: 'bridge@acme.aimaestro.local', inboxDir })));
    assert.ok(maestroVerify(body, 'bridge@acme.aimaestro.local', publicHex));
    assert.ok(!maestroVerify({ ...body, in_reply_to: 'msg_999' }, 'bridge@acme.aimaestro.local', publicHex));
  });

  it('sends unsigned when there is no key', () => {
    const signed = signRoute(request, { agentAddress: 'bridge@acme.aimaestro.local', inboxDir: path.join(os.tmpdir(), 'amp-sign-none', 'messages', 'inbox') });
    assert.strictEqual(signed.signature, undefined);
    assert.strictEqual(signRoute(request, { agentAddress: 'bridge@acme.aimaestro.local', inboxDir: '' }).signature, undefined);
  });
});

describe('omitNulls', () => {
  // The fields the gateways leave unknown: sender_name, fromName, messageId, inReplyTo, spam_score, auth.*
  const unknown = {
    to: 'support@acme.aimaestro.local',
    subject: 'Email from someone',
    in_reply_to: null,
    payload: {
      type: 'email', message: 'hi', fromName: null, messageId: undefined, inReplyTo: null,
      context: {
        channel: { sender_name: null, sender_id: 'u1' },
        security: { trust: 'external', spam_score: null, auth: { spf: null, dkim: undefined, dmarc: 'pass' } },
        attachments: [{ name: 'a.txt', contentType: null }, null],
        when: new Date(0),
      },
    },
  };
  const hasNull = (v: unknown): boolean => v === null
    || (typeof v === 'object' && !(v instanceof Date) && Object.values(v as object).some((x) => hasNull(x)));

  it('drops null and undefined keys at every level, keeps array elements and Dates', () => {
    assert.deepStrictEqual(omitNulls(unknown.payload), {
      type: 'email', message: 'hi',
      context: {
        channel: { sender_id: 'u1' },
        security: { trust: 'external', auth: { dmarc: 'pass' } },
        attachments: [{ name: 'a.txt' }, null],
        when: new Date(0),
      },
    });
  });

  it('signRoute sends no null field, signed or not, and the signature verifies', () => {
    const { inboxDir, publicHex } = agentDir();
    const body = JSON.parse(JSON.stringify(signRoute(unknown, { agentAddress: 'bridge@acme.aimaestro.local', inboxDir })));
    assert.ok(maestroVerify(body, 'bridge@acme.aimaestro.local', publicHex));
    assert.ok(!('in_reply_to' in body));
    body.payload.context.attachments.pop(); // the null array element is kept on purpose
    assert.ok(!hasNull(body));
    const unsigned = JSON.parse(JSON.stringify(signRoute(unknown, { agentAddress: 'bridge@acme.aimaestro.local', inboxDir: '' })));
    unsigned.payload.context.attachments.pop();
    assert.ok(!hasNull(unsigned));
  });
});

describe('AMP_SIGNING_KEY_FILE', () => {
  it('signs with the key file, as AMP_AGENT_ADDRESS, whatever the inbox dir holds', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'amp-key-')), 'signing.pem');
    fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    const other = agentDir('someone-else@acme.aimaestro.local');
    const from = 'email-bot@acme.aimaestro.local';
    const body = JSON.parse(JSON.stringify(signRoute(request, { agentAddress: from, inboxDir: other.inboxDir, signingKeyFile: keyFile })));
    const publicHex = (publicKey.export({ type: 'spki', format: 'der' }) as Buffer).subarray(-32).toString('hex');
    assert.ok(maestroVerify(body, from, publicHex));
    assert.strictEqual(maestroVerify(body, from, other.publicHex), false);
  });

  it('a key that is not Ed25519 is no key', async () => {
    const { hasSigningKey } = await import('../amp-sign.js');
    const keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'amp-key-')), 'rsa.pem');
    fs.writeFileSync(keyFile, crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
    assert.strictEqual(hasSigningKey({ agentAddress: 'a@acme.aimaestro.local', inboxDir: '', signingKeyFile: keyFile }), false);
  });
});

describe('fetchRoute', () => {
  function fakeFetch(answers: Response[]) {
    const bodies: Record<string, unknown>[] = [];
    const impl = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string));
      return answers.shift()!;
    }) as typeof fetch;
    return { impl, bodies };
  }
  const refused = () => new Response(JSON.stringify({ error: 'invalid_signature' }), { status: 403 });
  const signedInit = { method: 'POST', body: JSON.stringify({ ...request, signature: 'c2ln' }) };

  it('never retries unsigned when AI Maestro refuses the signature (spec test 26)', async () => {
    const { impl, bodies } = fakeFetch([refused(), new Response('{"id":"msg_1"}', { status: 200 })]);
    const res = await fetchRoute('http://maestro.example.com/api/v1/route', signedInit, impl);
    assert.strictEqual(res.status, 403);
    assert.strictEqual(bodies.length, 1);
    assert.strictEqual(bodies[0].signature, 'c2ln');
  });

  it('does not retry other answers, or an unsigned request', async () => {
    for (const answer of [new Response('{"error":"forbidden"}', { status: 403 }), new Response('{}', { status: 404 })]) {
      const { impl, bodies } = fakeFetch([answer]);
      const res = await fetchRoute('http://maestro.example.com/api/v1/route', signedInit, impl);
      assert.strictEqual(bodies.length, 1);
      assert.ok(await res.text(), 'body still readable');
    }
    const { impl, bodies } = fakeFetch([refused()]);
    await fetchRoute('http://maestro.example.com/api/v1/route', { body: JSON.stringify(request) }, impl);
    assert.strictEqual(bodies.length, 1);
  });
});
