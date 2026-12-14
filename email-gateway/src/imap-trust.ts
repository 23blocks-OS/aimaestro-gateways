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

function stripComments(s: string): string {
  let prev = '';
  let cur = s;
  while (prev !== cur) { prev = cur; cur = cur.replace(/\([^()]*\)/g, ' '); }
  return cur;
}

/** One Authentication-Results value (RFC 8601): "<authserv-id> [version]; method=result prop=x; ..." */
export function parseAuthenticationResults(value: string): AuthResults | null {
  const parts = stripComments(value).split(';').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const id = parts[0].split(/\s+/)[0].toLowerCase();
  if (!id || id.includes('=')) return null;
  const out: AuthResults = { authservId: id, dkim: [] };
  for (const seg of parts.slice(1)) {
    const m = /^([a-z0-9-]+)\s*=\s*([a-z0-9-]+)/i.exec(seg);
    if (!m) continue;
    const method = m[1].toLowerCase();
    const result = m[2].toLowerCase();
    const prop = (key: string) => new RegExp(`\\b${key.replace('.', '\\.')}\\s*=\\s*("[^"]*"|[^\\s;]+)`, 'i').exec(seg)?.[1]?.replace(/^"|"$/g, '');
    if (method === 'dmarc') out.dmarc = { result, headerFrom: prop('header.from') };
    else if (method === 'dkim') out.dkim.push({ result, d: prop('header.d') });
    else if (method === 'spf' && !out.spf) out.spf = { result, mailfrom: prop('smtp.mailfrom') };
  }
  return out;
}

/** The topmost Authentication-Results header that names our server; null when there is none. */
export function ourAuthResults(headers: Header[], authservId: string): AuthResults | null {
  if (!authservId) return null;
  for (const h of headers) {
    if (h.name !== 'authentication-results') continue;
    const parsed = parseAuthenticationResults(h.value);
    if (parsed && parsed.authservId === authservId.toLowerCase()) return parsed;
  }
  return null;
}

/** Every authserv-id seen (the shadow day logs these so the operator can confirm ours). */
export function seenAuthservIds(headers: Header[]): string[] {
  const ids: string[] = [];
  for (const h of headers) {
    if (h.name !== 'authentication-results') continue;
    const p = parseAuthenticationResults(h.value);
    if (p) ids.push(p.authservId);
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
  if (auth.dmarc?.result === 'pass' && (!auth.dmarc.headerFrom || aligned(auth.dmarc.headerFrom, fromDomain))) return 'dmarc';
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
  if (!onAllowlist(fromAddress, cfg.allowlist)) return { cls: 'external', reason: 'sender not on the allowlist', via, seenIds, auth };
  if (via) return { cls: 'operator', reason: `allowlisted and authenticated (${via})`, via, seenIds, auth };
  const why = !cfg.authservId ? 'authserv_id is not set'
    : seenIds.includes(cfg.authservId.toLowerCase()) ? 'authentication did not pass' : 'no Authentication-Results from our server';
  return { cls: 'spoofed', reason: `allowlisted but not authenticated (${why})`, seenIds, auth };
}
