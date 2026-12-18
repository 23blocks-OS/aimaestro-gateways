/**
 * G10: attachments carried with the AMP message, so agents on other hosts and remote agents get the files.
 *
 * Inbound: each saved, not-quarantined attachment is uploaded to the gateway's own AI Maestro through the AMP
 * attachment flow (agentmessaging/protocol spec/attachment-guide.md 4: upload, PUT, confirm, status) and listed in
 * `payload.attachments`. A file that cannot be uploaded stays a local path only (same-host agents still open it).
 *
 * Outbound: an agent's emailReply may carry AMP attachments (`payload.attachments`, the provider form). The gateway
 * fetches each one by its reference, checks size and digest, and sends it as a mail attachment. Only AI Maestro's
 * attachment path is ever fetched: from the gateway's own AI Maestro, or from an origin in AMP_ATTACHMENT_ORIGINS
 * (other hosts of the network). Never a redirect, never another path, never a local file.
 */

import fs from 'fs';
import { createHash } from 'crypto';
import { clip } from './log-hygiene.js';
import type { GatewayConfig } from './types.js';

/** AI Maestro's limits (lib/amp-attachments.ts, AMP spec 9) */
export const AMP_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const AMP_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
export const AMP_MAX_ATTACHMENTS = 10;

const ID = /^att_\d{1,20}_[a-f0-9]{8,64}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
// Control characters, and format and line-separator characters (U+202E and the like) that make a name read as another
const CONTROL = /[\x00-\x1f\x7f\p{Cf}\u2028\u2029]/u;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
/**
 * Only these are routed in a message. On a send this reads the agent's own claim (AI Maestro serves a suspicious
 * file too); it can send the same bytes inline anyway, so it is a check on honest mistakes, not on the agent.
 * (Spec 3: never pending, unscanned or rejected; suspicious is refused here.)
 */
const SCANNED_OK = new Set(['clean', 'basic_clean']);

/** The AMP attachment object (spec 3, provider form) */
export interface AmpAttachment {
  id: string;
  filename: string;
  content_type: string;
  size: number;
  digest: string;
  url: string;
  scan_status: string;
  uploaded_at: string;
  expires_at: string;
}

/** A file name AI Maestro takes: [a-zA-Z0-9._-], no leading or trailing dot, no reserved name, at most 255 */
export function ampFilename(name: string): string {
  let s = String(name).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^[._]+|[._]+$/g, '');
  if (s.length > 200) s = s.slice(-200).replace(/^[._]+/, '');
  if (!s) s = 'attachment';
  if (RESERVED.test(s.split('.')[0])) s = `file-${s}`;
  return s;
}

/** A MIME type as a plain token pair; anything else is sent as application/octet-stream */
function plainType(t: unknown): string {
  const v = typeof t === 'string' ? t.toLowerCase().split(';')[0].trim() : '';
  return /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,99}$/.test(v) ? v : 'application/octet-stream';
}

async function json(res: Response, what: string): Promise<any> {
  if (!res.ok) throw new Error(`${what} answered ${res.status}${res.status === 404 ? ' (this AI Maestro has no AMP attachments)' : ''}: ${clip(await res.text().catch(() => ''), 120)}`);
  return res.json();
}

/**
 * Upload one file to the gateway's own AI Maestro and return its AMP attachment object. Throws with the reason.
 * The upload URL AI Maestro answers is used only for its path and token, always sent to the configured AI Maestro:
 * the gateway never PUTs a file to another host.
 */
export async function uploadAttachment(
  config: GatewayConfig,
  file: { path: string; name: string; type: string },
  fetchImpl: typeof fetch = fetch,
): Promise<AmpAttachment> {
  const base = config.amp.maestroUrl.replace(/\/+$/, '');
  const auth = { Authorization: `Bearer ${config.amp.apiKey}` };
  const bytes = await fs.promises.readFile(file.path);
  if (bytes.length > AMP_MAX_ATTACHMENT_BYTES) throw new Error('over the AMP attachment size limit');
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const filename = ampFilename(file.name);
  const contentType = plainType(file.type);

  const init = await json(await fetchImpl(`${base}/api/v1/attachments/upload`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename, content_type: contentType, size: bytes.length, digest }),
    signal: AbortSignal.timeout(10_000), redirect: 'error',
  }), 'upload request');
  const id = init?.attachment_id;
  if (typeof id !== 'string' || !ID.test(id)) throw new Error('upload request answered no valid attachment id');
  let put: URL;
  try { put = new URL(String(init.upload_url)); } catch { throw new Error('upload request answered no valid upload URL'); }
  if (put.pathname !== `/api/v1/attachments/${id}/content`) throw new Error('upload URL is not this attachment\'s content path');

  await json(await fetchImpl(`${base}${put.pathname}${put.search}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes,
    signal: AbortSignal.timeout(120_000), redirect: 'error',
  }), 'upload');
  const confirmed = await json(await fetchImpl(`${base}/api/v1/attachments/${id}/confirm`, {
    method: 'POST', headers: auth, signal: AbortSignal.timeout(10_000), redirect: 'error',
  }), 'confirm');
  if (!SCANNED_OK.has(confirmed?.scan_status)) throw new Error(`scan status ${clip(String(confirmed?.scan_status), 20)}`);
  const st = await json(await fetchImpl(`${base}/api/v1/attachments/${id}`, {
    headers: auth, signal: AbortSignal.timeout(10_000), redirect: 'error',
  }), 'status');
  if (st?.id !== id || st.digest !== digest || st.size !== bytes.length || !SCANNED_OK.has(st.scan_status)) throw new Error('status does not match the upload');
  if (typeof st.url !== 'string' || !/^https?:\/\//.test(st.url)) throw new Error('status has no download URL');
  return {
    id, filename: typeof st.filename === 'string' ? st.filename : filename, content_type: contentType, size: bytes.length, digest,
    url: st.url, scan_status: st.scan_status, uploaded_at: String(st.uploaded_at ?? ''), expires_at: String(st.expires_at ?? ''),
  };
}

/** AMP_ATTACHMENT_ORIGINS: a comma list of http(s) origins of other AI Maestro hosts; throws on a bad entry */
export function parseAttachmentOrigins(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    let u: URL;
    try { u = new URL(s); } catch { throw new Error(`AMP_ATTACHMENT_ORIGINS: "${clip(s, 60)}" is not a URL`); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`AMP_ATTACHMENT_ORIGINS: "${clip(s, 60)}" is not http or https`);
    if (u.username || u.password) throw new Error('AMP_ATTACHMENT_ORIGINS: an origin may not carry a user or password');
    return u.origin;
  });
}

/** A mail attachment as both transports take it (outbound.ts EmailAttachment) */
export interface FetchedAttachment { name: string; type: string; content: string }

/**
 * Why this payload.attachments list cannot be sent, or null. Checked before anything is fetched, so the caps hold
 * before a byte is read: `inline` is what the request already holds (count, and bytes at base64 size); `maxBase64`
 * the cap per attachment and `maxTotal` the cap for the whole request, counted at base64 size as inline ones are.
 */
export function checkAmpAttachments(
  list: unknown, inline: { count: number; bytes: number }, limits: { maxCount: number; maxBase64: number; maxTotal: number },
): string | null {
  if (list == null) return null;
  if (!Array.isArray(list)) return 'payload.attachments is not a list';
  const { maxCount, maxBase64, maxTotal } = limits;
  if (inline.count + list.length > maxCount) return `more than ${maxCount} attachments`;
  let total = inline.bytes;
  for (const a of list) {
    if (!a || typeof a !== 'object') return 'an AMP attachment is not an object';
    if (a.storage === 'afp') return 'AFP attachments (afp://) are not supported by the email gateway: attach the file through AMP (amp-send.sh --attach)';
    if (typeof a.id !== 'string' || !ID.test(a.id)) return 'an AMP attachment has no valid id';
    if (typeof a.filename !== 'string' || !a.filename || a.filename.length > 255 || CONTROL.test(a.filename)) return 'an AMP attachment has no valid filename';
    if (typeof a.content_type !== 'string' || CONTROL.test(a.content_type)) return 'an AMP attachment has no valid content_type';
    if (!Number.isInteger(a.size) || a.size < 0 || Math.ceil(a.size / 3) * 4 > maxBase64) return `an AMP attachment is larger than the gateway's attachment limit`;
    total += Math.ceil(a.size / 3) * 4;
    if (total > maxTotal) return `message larger than ${maxTotal / 1024 / 1024} MB with its attachments`;
    if (typeof a.digest !== 'string' || !DIGEST.test(a.digest)) return 'an AMP attachment has no valid sha256 digest';
    if (!SCANNED_OK.has(a.scan_status)) return `an AMP attachment's scan status is not clean (${clip(String(a.scan_status), 20)})`;
    if (refOf(a) === null) return 'an AMP attachment URL is not an AI Maestro attachment download URL';
  }
  return null;
}

/** The download URL's path and token, or null when it is not exactly AI Maestro's attachment content path */
function refOf(a: { id: string; url?: unknown }): URL | null {
  let u: URL;
  try { u = new URL(String(a.url)); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password || u.hash) return null;
  if (u.pathname !== `/api/v1/attachments/${a.id}/content`) return null;
  const keys = [...u.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== 'token') return null;
  return u;
}

/**
 * Fetch every AMP attachment of a request (already passed checkAmpAttachments). A URL whose origin is listed in
 * AMP_ATTACHMENT_ORIGINS is fetched there; any other is fetched from the gateway's own AI Maestro (the path and token
 * only), so an agent cannot make the gateway call a host nobody listed. Throws with the reason.
 */
export async function fetchAmpAttachments(
  config: GatewayConfig,
  list: Array<{ id: string; filename: string; content_type: string; size: number; digest: string; url: string }>,
  fetchImpl: typeof fetch = fetch,
): Promise<FetchedAttachment[]> {
  const own = config.amp.maestroUrl.replace(/\/+$/, '');
  const allowed = new Set(config.amp.attachmentOrigins ?? []);
  const out: FetchedAttachment[] = [];
  for (const a of list) {
    const ref = refOf(a)!;
    const listed = allowed.has(ref.origin);
    const target = `${listed ? ref.origin : own}${ref.pathname}${ref.search}`;
    const ownOrigin = new URL(own).origin;
    let res: Response;
    try {
      res = await fetchImpl(target, { signal: AbortSignal.timeout(60_000), redirect: 'error' });
    } catch {
      throw new Error(`could not fetch attachment ${a.id}`);
    }
    if (!res.ok) {
      const elsewhere = !listed && ref.origin !== ownOrigin;
      const why = elsewhere ? `: it is on ${ref.host}, which is not in this gateway's AMP_ATTACHMENT_ORIGINS`
        : res.status === 410 ? ': its download link expired; attach the file again and send again' : '';
      throw new Error(`attachment ${a.id} could not be fetched (${res.status})${why}`);
    }
    const bytes = await readCapped(res, a.size);
    if (bytes === null || bytes.length !== a.size) throw new Error(`attachment ${a.id} is not the size it declares`);
    if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== a.digest) throw new Error(`attachment ${a.id} does not match its digest`);
    out.push({ name: a.filename, type: plainType(a.content_type), content: bytes.toString('base64') });
  }
  return out;
}

/** The body, or null as soon as it is longer than `max` bytes (never read whole into memory first) */
async function readCapped(res: Response, max: number): Promise<Buffer | null> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) { await res.body?.cancel().catch(() => {}); return null; }
  if (!res.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let n = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}
