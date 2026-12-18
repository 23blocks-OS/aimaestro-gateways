/**
 * Who an IMAP mail is from, and whether the receiving server vouched for it (spec 3.5).
 * Ported from AI Maestro's tools/email-bridge trust.ts, rules unchanged; the bridge's "company"
 * class is not used here.
 *
 *   operator - on the allowlist AND our receiving server's authentication passed (aligned)
 *   spoofed  - on the allowlist but not authenticated: quarantined, never delivered
 *   external - everyone else
 *
 * Authentication is read ONLY from the topmost Authentication-Results header whose authserv-id is the
 * mailbox's authserv_id. Other Authentication-Results, Received-SPF, ARC-* and X-* count for nothing.
 */

import { getDomain } from 'tldts';

export type SenderClass = 'operator' | 'external' | 'spoofed';

export interface Header { name: string; value: string }

/** Split a raw header block into headers, top first, folded lines joined; stops at the blank line. */
export function parseHeaderBlock(raw: string): Header[] {
  const out: Header[] = [];
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    if (line === '') break;
    if (/^[ \t]/.test(line) && out.length > 0) {
      out[out.length - 1].value += ' ' + line.trim();
      continue;
    }
    const i = line.indexOf(':');
    if (i <= 0) continue;
    out.push({ name: line.slice(0, i).trim().toLowerCase(), value: line.slice(i + 1).trim() });
  }
  return out;
}

export interface AuthResults {
  authservId: string;
  dmarc?: { result: string; headerFrom?: string };
  dkim: Array<{ result: string; d?: string }>;
  spf?: { result: string; mailfrom?: string };
}

/**
 * Split an Authentication-Results value on ";" the way RFC 8601 reads it: comments "(...)" (nested, with
 * quoted pairs) are dropped, and a ";" or "(" inside a quoted string is text, never structure. Null when a
 * quote or comment is left open (never guessed: not passed).
 */
function splitResults(value: string): string[] | null {
  const parts: string[] = [];
  let cur = '';
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === '\\' && (quoted || depth > 0)) { if (depth === 0) cur += c + (value[i + 1] ?? ''); i++; continue; }
    if (quoted) { cur += c; if (c === '"') quoted = false; continue; }
    if (depth > 0) { if (c === '(') depth++; else if (c === ')') depth--; continue; }
    if (c === '(') { depth = 1; cur += ' '; continue; }
    if (c === '"') { quoted = true; cur += c; continue; }
    if (c === ';') { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (quoted || depth > 0) return null;
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** One Authentication-Results value (RFC 8601): "<authserv-id> [version]; method=result prop=x; ..." */
export function parseAuthenticationResults(value: string): AuthResults | null {
  const parts = splitResults(value);
  if (!parts || parts.length === 0) return null;
  const id = parts[0].split(/\s+/)[0].toLowerCase();
  if (!id || id.includes('=')) return null;
  const out: AuthResults = { authservId: id, dkim: [] };
  for (const seg of parts.slice(1)) {
    const m = /^([a-z0-9-]+)\s*=\s*([a-z0-9-]+)/i.exec(seg);
    if (!m) continue;
    const method = m[1].toLowerCase();
    const result = m[2].toLowerCase();
    // Quoted strings are text: emptied first, so a key or a value inside one is never read (a quoted value is
    // never taken as an address or a domain)
    const bare = seg.replace(/"(?:[^"\\]|\\.)*"/g, '""');
    const prop = (key: string) => {
      const v = new RegExp(`(?:^|\\s)${key.replace('.', '\\.')}\\s*=\\s*([^\\s";]*)`, 'i').exec(bare)?.[1];
      return v || undefined;
    };
    if (method === 'dmarc' && !out.dmarc) out.dmarc = { result, headerFrom: prop('header.from') };
    // Google writes header.i=@domain and no header.d; a verifier passes i= only at d= or below it
    else if (method === 'dkim') out.dkim.push({ result, d: prop('header.d') ?? prop('header.i')?.replace(/^.*@/, '') });
    else if (method === 'spf' && !out.spf) out.spf = { result, mailfrom: prop('smtp.mailfrom') };
  }
  return out;
}

/** The first token of an Authentication-Results value (comments before it skipped), lower case */
function authservToken(value: string): string {
  let v = value.trimStart();
  while (v.startsWith('(')) {
    let depth = 0;
    let i = 0;
    for (; i < v.length; i++) {
      if (v[i] === '\\') { i++; continue; }
      if (v[i] === '(') depth++;
      else if (v[i] === ')' && --depth === 0) break;
    }
    v = v.slice(i + 1).trimStart();
  }
  return (v.split(/[\s;(]/)[0] ?? '').toLowerCase();
}

/** The topmost Authentication-Results header that names our server; null when there is none. */
export function ourAuthResults(headers: Header[], authservId: string): AuthResults | null {
  if (!authservId) return null;
  for (const h of headers) {
    if (h.name !== 'authentication-results') continue;
    // Picked by its authserv-id token alone, then parsed: when our own header does not parse (a sender-chosen
    // MAIL FROM left a quote or comment open), the answer is "not passed", never a header further down
    if (authservToken(h.value) === authservId.toLowerCase()) return parseAuthenticationResults(h.value);
  }
  return null;
}

/** Every authserv-id seen (the shadow day logs these so the operator can confirm ours). */
export function seenAuthservIds(headers: Header[]): string[] {
  const ids: string[] = [];
  for (const h of headers) {
    if (h.name !== 'authentication-results') continue;
    // By the id token: a header of ours that does not parse is still seen (its reason is "did not pass")
    const id = authservToken(h.value);
    if (id && !id.includes('=')) ids.push(id);
  }
  return ids;
}

/** The organisational domain (public suffix list), or null for a bare suffix or garbage. */
export function orgDomain(host: string | undefined): string | null {
  if (!host) return null;
  const h = host.includes('@') ? host.slice(host.lastIndexOf('@') + 1) : host;
  return getDomain(h.trim().toLowerCase(), { allowPrivateDomains: false });
}

export function aligned(a: string | undefined, b: string | undefined): boolean {
  const x = orgDomain(a);
  const y = orgDomain(b);
  return x !== null && y !== null && x === y;
}

export type AuthVia = 'dmarc' | 'dkim' | 'spf';

/** Did our server vouch for this From domain? Returns how, or null. */
export function authenticated(auth: AuthResults | null, fromAddress: string): AuthVia | null {
  if (!auth) return null;
  const fromDomain = fromAddress.slice(fromAddress.lastIndexOf('@') + 1);
  // DMARC vouches for the domain it names: no header.from, no vouching
  if (auth.dmarc?.result === 'pass' && aligned(auth.dmarc.headerFrom, fromDomain)) return 'dmarc';
  if (auth.dkim.some((d) => d.result === 'pass' && aligned(d.d, fromDomain))) return 'dkim';
  if (auth.spf?.result === 'pass' && aligned(auth.spf.mailfrom, fromDomain)) return 'spf';
  return null;
}

/** Exact address, or "@domain" for exactly that domain (no subdomains). */
export function onAllowlist(fromAddress: string, allowlist: string[]): boolean {
  const addr = fromAddress.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(addr)) return false;
  const domain = addr.slice(addr.lastIndexOf('@'));
  return allowlist.some((entry) => entry === addr || (entry.startsWith('@') && entry === domain));
}

export interface Classification {
  cls: SenderClass;
  /** Safe to log: no subject, no body, no address */
  reason: string;
  /** Set when our server authenticated the From domain (aligned), whatever the class */
  via?: AuthVia;
  seenIds: string[];
  /** What our server said, for context.security.auth */
  auth: { spf: string; dkim: boolean | null; dmarc: string };
}

export function classifySender(fromAddress: string, headers: Header[], cfg: { allowlist: string[]; authservId: string }): Classification {
  const seenIds = seenAuthservIds(headers);
  const ours = ourAuthResults(headers, cfg.authservId);
  const auth = {
    spf: ours?.spf?.result ?? 'none',
    dkim: ours && ours.dkim.length > 0 ? ours.dkim.some((d) => d.result === 'pass') : null,
    dmarc: ours?.dmarc?.result ?? 'none',
  };
  // via: our server vouched for the From domain (also decides whether a sender rule applies, spec 3.4)
  const via = authenticated(ours, fromAddress) ?? undefined;
  // No authserv_id (G8): nothing can be authenticated, so an allowlisted sender is outside, not quarantined
  if (!cfg.authservId) return { cls: 'external', reason: 'authserv_id is not set: every sender is outside', seenIds, auth };
  if (!onAllowlist(fromAddress, cfg.allowlist)) return { cls: 'external', reason: 'sender not on the allowlist', via, seenIds, auth };
  if (via) return { cls: 'operator', reason: `allowlisted and authenticated (${via})`, via, seenIds, auth };
  const why = seenIds.includes(cfg.authservId.toLowerCase()) ? 'authentication did not pass' : 'no Authentication-Results from our server';
  return { cls: 'spoofed', reason: `allowlisted but not authenticated (${why})`, seenIds, auth };
}
