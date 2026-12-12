/**
 * AMP route signing (AMP 07-security).
 *
 * Signs every POST /api/v1/route with the Ed25519 key amp-bootstrap saved, over
 * the string AI Maestro verifies (agents-web lib/amp-trust.ts signingString):
 *
 *   from|to|subject|priority|in_reply_to|base64(sha256(canonical JSON of payload))
 *
 * `from` is the address registered with the key; priority defaults to "normal",
 * in_reply_to to "". The base64 signature goes in the request body as `signature`.
 * Without a key the request goes out unsigned, as before (logged once).
 */

import { createHash, createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface RouteFields {
  to: string;
  subject: string;
  priority?: string;
  in_reply_to?: string | null;
  payload: unknown;
}

interface Signer { key: KeyObject; from: string }

/** JSON with keys sorted at every level, compact separators: the payload form AMP hashes. */
export function canonicalStringify(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    v === null || typeof v !== 'object' || Array.isArray(v)
      ? v
      : Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])));
}

export function signingString(from: string, f: RouteFields): string {
  const payloadHash = createHash('sha256').update(canonicalStringify(f.payload)).digest('base64');
  return [from, f.to, f.subject, f.priority || 'normal', f.in_reply_to || '', payloadHash].join('|');
}

const signers = new Map<string, Signer | null>();
let signedAs = '';
let warnedRefused = false;

/** Bootstrap keeps the agent dir as <dir>/messages/inbox, <dir>/keys/private.pem and <dir>/config.json. */
function loadSigner(amp: { agentAddress: string; inboxDir: string }): Signer | null {
  const cached = signers.get(amp.inboxDir);
  if (cached !== undefined) return cached;
  let signer: Signer | null = null;
  try {
    if (!amp.inboxDir) throw new Error('no AMP inbox dir');
    const agentDir = resolve(amp.inboxDir, '..', '..');
    const key = createPrivateKey(readFileSync(resolve(agentDir, 'keys', 'private.pem')));
    let from = amp.agentAddress;
    try {
      from = JSON.parse(readFileSync(resolve(agentDir, 'config.json'), 'utf-8')).address || from;
    } catch { /* no config.json: use the configured address */ }
    signer = { key, from };
    signedAs = from;
  } catch (err) {
    console.warn(`[AMP] No signing key (${(err as Error).message}); route requests go out unsigned`);
  }
  signers.set(amp.inboxDir, signer);
  return signer;
}

/** The route request with its AMP signature added, or unchanged when there is no key. */
export function signRoute<T extends RouteFields>(
  req: T,
  amp: { agentAddress: string; inboxDir: string },
): T & { signature?: string } {
  const signer = loadSigner(amp);
  if (!signer) return req;
  const signature = sign(null, Buffer.from(signingString(signer.from, req)), signer.key).toString('base64');
  return { ...req, signature };
}

/**
 * fetch for /api/v1/route: when AI Maestro refuses the signature (403 invalid_signature),
 * warn and send once more unsigned. A wrong registration then keeps working as before signing;
 * under AMP_REQUIRE_SIGNATURES=1 the unsigned retry is refused too, so nothing is weakened.
 */
export async function fetchRoute(url: string, init: RequestInit, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const response = await fetchImpl(url, init);
  if (response.status !== 403 || typeof init.body !== 'string') return response;
  const body = JSON.parse(init.body) as { signature?: string };
  if (!body.signature) return response;
  const answer = (await response.clone().json().catch(() => null)) as { error?: string } | null;
  if (answer?.error !== 'invalid_signature') return response;
  if (!warnedRefused) {
    warnedRefused = true;
    console.warn(`[AMP] AI Maestro refused this gateway's signature (signed as ${signedAs || 'unknown'}): its registered address or key differs. Fix the gateway's AMP registration; sending unsigned meanwhile`);
  }
  delete body.signature;
  return fetchImpl(url, { ...init, body: JSON.stringify(body) });
}
