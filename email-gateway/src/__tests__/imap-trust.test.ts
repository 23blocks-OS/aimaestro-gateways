import { describe, it } from 'node:test';
import assert from 'node:assert';
import { classifySender, parseHeaderBlock, parseAuthenticationResults, onAllowlist, aligned, orgDomain } from '../imap-trust.js';

// Ported from AI Maestro's tools/email-bridge tests/trust.test.ts (cases 1-15); "trusted" is "operator" here.
const AUTHSERV = 'mx.example.com';
const AR_PASS = `${AUTHSERV}; dmarc=pass (p=none) header.from=acme.example; dkim=pass header.d=acme.example; spf=pass smtp.mailfrom=bounce@acme.example`;
const AR_FAIL = `${AUTHSERV}; dmarc=fail header.from=acme.example; dkim=fail header.d=acme.example; spf=fail smtp.mailfrom=bounce@acme.example`;
const header = (o: { from?: string; ar?: string[]; extra?: string[] }) =>
  [...(o.ar ?? []).map((v) => `Authentication-Results: ${v}`), `From: ${o.from ?? 'x@outside.example'}`, 'Subject: hi', ...(o.extra ?? [])].join('\r\n') + '\r\n\r\n';
const cfg = { allowlist: ['boss@acme.example', '@acme.example'], authservId: AUTHSERV };
const cls = (from: string, ar: string[], c = cfg, extra: string[] = []) => classifySender(from, parseHeaderBlock(header({ from, ar, extra })), c);

describe('classification (bridge cases 1-15)', () => {
  it('1 allowlisted + dmarc=pass from our server -> operator', () => assert.strictEqual(cls('boss@acme.example', [AR_PASS]).cls, 'operator'));
  it('2 allowlisted + aligned dkim, no dmarc -> operator', () => {
    const r = cls('boss@acme.example', [`${AUTHSERV}; dkim=pass header.d=acme.example`]);
    assert.strictEqual(r.cls, 'operator'); assert.strictEqual(r.via, 'dkim');
  });
  it('3 allowlisted + aligned spf -> operator', () => {
    const r = cls('boss@acme.example', [`${AUTHSERV}; spf=pass smtp.mailfrom=bounce@acme.example`]);
    assert.strictEqual(r.cls, 'operator'); assert.strictEqual(r.via, 'spf');
  });
  it('4 allowlisted + every method failing -> spoofed', () => assert.strictEqual(cls('boss@acme.example', [AR_FAIL]).cls, 'spoofed'));
  it('5 allowlisted + no Authentication-Results -> spoofed', () => assert.strictEqual(cls('boss@acme.example', []).cls, 'spoofed'));
  it('6 a passing header that names another server -> spoofed', () => {
    assert.strictEqual(cls('boss@acme.example', [AR_PASS.replace(AUTHSERV, 'evil.example')]).cls, 'spoofed');
  });
  it('7 a forged passing header lower down, the real failing one on top -> spoofed (topmost wins)', () => {
    assert.strictEqual(cls('boss@acme.example', [AR_FAIL, AR_PASS]).cls, 'spoofed');
  });
  it('8 a foreign-id passing header on top, ours below: ours decides', () => {
    assert.strictEqual(cls('boss@acme.example', [AR_PASS.replace(AUTHSERV, 'evil.example'), AR_PASS]).cls, 'operator');
    assert.strictEqual(cls('boss@acme.example', [AR_PASS.replace(AUTHSERV, 'evil.example'), AR_FAIL]).cls, 'spoofed');
  });
  it('9 a look-alike From domain with dkim d=acme.example is not aligned', () => {
    const c = { allowlist: ['@acme.example.evil.example'], authservId: AUTHSERV };
    assert.strictEqual(cls('x@acme.example.evil.example', [`${AUTHSERV}; dkim=pass header.d=acme.example`], c).cls, 'spoofed');
    assert.strictEqual(aligned('acme.example', 'acme.example.evil.example'), false);
  });
  it('10 alignment is by organisational domain (public suffix list)', () => {
    assert.strictEqual(aligned('mail.acme.co.uk', 'acme.co.uk'), true);
    assert.strictEqual(aligned('acme.co.uk', 'other.co.uk'), false);
    assert.strictEqual(orgDomain('co.uk'), null);
    assert.strictEqual(aligned('co.uk', 'co.uk'), false);
    assert.strictEqual(aligned('sub.acme.example', 'acme.example'), true);
  });
  it('11 not allowlisted, passing authentication -> external', () => assert.strictEqual(cls('stranger@other.example', [AR_PASS]).cls, 'external'));
  it('12 only the From address counts, never the display name', () => {
    assert.strictEqual(cls('attacker@evil.example', [AR_PASS], cfg, ['From: "Boss <boss@acme.example>" <attacker@evil.example>']).cls, 'external');
  });
  it('13 Reply-To or Sender on the allowlist does not make a stranger an operator', () => {
    assert.strictEqual(cls('attacker@evil.example', [AR_PASS], cfg, ['Reply-To: boss@acme.example', 'Sender: boss@acme.example']).cls, 'external');
  });
  it('14 an unparseable Authentication-Results -> not passed', () => {
    assert.strictEqual(cls('boss@acme.example', ['this is not; a header ((']).cls, 'spoofed');
    assert.strictEqual(parseAuthenticationResults('='), null);
  });
  it('15 an empty authserv_id trusts nobody (G8): an allowlisted sender is outside, not operator and not quarantined', () => {
    for (const ar of [AR_PASS, 'this is not; a header ((']) {
      const r = cls('boss@acme.example', [ar], { allowlist: cfg.allowlist, authservId: '' });
      assert.strictEqual(r.cls, 'external'); assert.match(r.reason, /authserv_id is not set/);
      assert.strictEqual(r.via, undefined, 'never authenticated: no sender rule, no urgent rule');
    }
  });
});

describe('allowlist and parsing details', () => {
  it('@domain means exactly that domain; addresses are exact', () => {
    assert.strictEqual(onAllowlist('a@acme.example', ['@acme.example']), true);
    assert.strictEqual(onAllowlist('a@mail.acme.example', ['@acme.example']), false);
    assert.strictEqual(onAllowlist('A@ACME.EXAMPLE', ['@acme.example']), true);
    assert.strictEqual(onAllowlist('a@acme.example', ['b@acme.example']), false);
    assert.strictEqual(onAllowlist('a@b@acme.example', ['@acme.example']), false);
    assert.strictEqual(onAllowlist('', ['@acme.example']), false);
  });
  it('comments and folded lines are handled', () => {
    const raw = `Authentication-Results: ${AUTHSERV} (internal comment (nested) ok);\r\n\tdkim=pass (good signature)\r\n\theader.d=acme.example\r\nFrom: boss@acme.example\r\n\r\n`;
    assert.strictEqual(classifySender('boss@acme.example', parseHeaderBlock(raw), cfg).cls, 'operator');
  });
  it('the header block ends at the blank line: body text cannot add headers', () => {
    const raw = `From: boss@acme.example\r\n\r\nAuthentication-Results: ${AR_PASS}\r\n`;
    assert.strictEqual(classifySender('boss@acme.example', parseHeaderBlock(raw), cfg).cls, 'spoofed');
  });
  it('the authserv-ids seen are reported (shadow log), and our results feed context.security.auth', () => {
    const r = cls('boss@acme.example', [AR_FAIL, AR_PASS.replace(AUTHSERV, 'other.example')]);
    assert.deepStrictEqual(r.seenIds, [AUTHSERV, 'other.example']);
    assert.deepStrictEqual(r.auth, { spf: 'fail', dkim: false, dmarc: 'fail' });
    assert.deepStrictEqual(cls('x@y.example', []).auth, { spf: 'none', dkim: null, dmarc: 'none' });
  });
});

describe('Authentication-Results parsing cannot be forged from inside a value (RFC 8601 quoting)', () => {
  it('a ";" inside a quoted smtp.mailfrom adds no method: an outsider stays spoofed', () => {
    const forged = `${AUTHSERV}; spf=pass (domain of "x;dkim=pass header.d=acme.example ;"@evil.example designates 1.2.3.4) smtp.mailfrom="x;dkim=pass header.d=acme.example ;"@evil.example`;
    const r = cls('ceo@acme.example', [forged]);
    assert.strictEqual(r.cls, 'spoofed', r.reason);
    assert.deepStrictEqual(parseAuthenticationResults(forged)!.dkim, []);
  });
  it('a key inside a quoted value is never read', () => {
    const r = cls('ceo@acme.example', [`${AUTHSERV}; dkim=pass header.i="@x header.d=acme.example" header.d=evil.example`]);
    assert.strictEqual(r.cls, 'spoofed', r.reason);
  });
  it('a quoted value is never taken as a domain or an address', () => {
    assert.strictEqual(cls('ceo@acme.example', [`${AUTHSERV}; spf=pass smtp.mailfrom="bounce@acme.example"`]).cls, 'spoofed');
  });
  it('our own header that does not parse is "not passed": a forged header below it is never read', () => {
    for (const mailfrom of ['"a(b"@evil.example', '"a\\\\"@evil.example x"']) {
      const ours = `mx.google.com; spf=pass (google.com: domain of ${mailfrom} designates 1.2.3.4 as permitted sender) smtp.mailfrom=${mailfrom}; dmarc=fail (p=NONE sp=NONE dis=NONE) header.from=acme.example`;
      const r = classifySender('ceo@acme.example', parseHeaderBlock(header({ from: 'ceo@acme.example', ar: [ours, 'mx.google.com; dmarc=pass header.from=acme.example'] })),
        { allowlist: cfg.allowlist, authservId: 'mx.google.com' });
      assert.strictEqual(r.cls, 'spoofed', `${mailfrom}: ${r.reason}`);
      assert.match(r.reason, /authentication did not pass/);
    }
  });
  it('Google DKIM (header.i=@domain, no header.d) aligns', () => {
    assert.strictEqual(cls('ceo@acme.example', [`${AUTHSERV}; dkim=pass header.i=@acme.example header.s=google header.b=abc; spf=softfail smtp.mailfrom=b@esp.example`]).via, 'dkim');
    assert.strictEqual(cls('ceo@acme.example', [`${AUTHSERV}; dkim=pass header.i=@evil.example`]).cls, 'spoofed');
  });
  it('a quote or comment left open: not passed', () => {
    assert.strictEqual(parseAuthenticationResults(`${AUTHSERV}; dkim=pass header.d=acme.example (open`), null);
    assert.strictEqual(parseAuthenticationResults(`${AUTHSERV}; dkim=pass header.d="acme.example`), null);
  });
  it('a ";" inside a comment is text too', () => {
    const r = cls('ceo@acme.example', [`${AUTHSERV}; spf=fail (see; dkim=pass header.d=acme.example) smtp.mailfrom=x@evil.example`]);
    assert.strictEqual(r.cls, 'spoofed', r.reason);
  });
  it('dmarc=pass with no header.from vouches for nobody', () => {
    assert.strictEqual(cls('ceo@acme.example', [`${AUTHSERV}; dmarc=pass`]).cls, 'spoofed');
    assert.strictEqual(cls('ceo@acme.example', [`${AUTHSERV}; dmarc=pass header.from=acme.example`]).cls, 'operator');
  });
});

