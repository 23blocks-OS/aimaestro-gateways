/**
 * Inbound guards for Mandrill events: spam signals for the agent, an optional
 * spam drop, and a store that skips Mandrill's retries of an event already
 * forwarded (or still being forwarded).
 */

import crypto, { timingSafeEqual } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { EmailAuthResult } from './content-security.js';

/** Spam and authentication fields added to payload.context.security. */
export function spamSignals(msg: { spam_report?: { score?: unknown } }, authResult: EmailAuthResult) {
  const score = msg?.spam_report?.score;
  return {
    spam_score: typeof score === 'number' && Number.isFinite(score) ? score : null,
    auth: {
      spf: authResult.spf ?? 'none',
      dkim: authResult.dkim ? authResult.dkim.valid : null,
      dmarc: authResult.dmarc ?? 'none',
    },
  };
}

/** Threshold unset (null) never drops; an event without a score is never dropped. */
export function shouldDropSpam(score: number | null, threshold: number | null): boolean {
  return threshold !== null && score !== null && score >= threshold;
}

/** Parse EMAIL_SPAM_DROP_SCORE: unset, empty or not a number means no drop. */
export function parseSpamDropScore(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

const TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Mandrill event ids already forwarded (persisted, 24 h TTL) or in flight
 * (memory only: after a restart an unfinished forward must be retried).
 */
export class InboundDedupStore {
  private done = new Map<string, number>();
  private inFlight = new Set<string>();

  constructor(private filePath: string, private ttlMs = TTL_MS) {
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, number>;
      for (const [id, at] of Object.entries(data)) {
        if (typeof at === 'number') this.done.set(id, at);
      }
    } catch { /* first run or unreadable file: start empty */ }
    this.prune();
  }

  /** Returns false if the id is done or in flight; otherwise marks it in flight. */
  claim(id: string): boolean {
    this.prune();
    if (this.done.has(id) || this.inFlight.has(id)) return false;
    this.inFlight.add(id);
    return true;
  }

  markDone(id: string): void {
    this.inFlight.delete(id);
    this.done.set(id, Date.now());
    this.save();
  }

  /** Forward failed: forget the id so Mandrill's retry is delivered. */
  release(id: string): void {
    this.inFlight.delete(id);
  }

  has(id: string): boolean {
    this.prune();
    return this.done.has(id) || this.inFlight.has(id);
  }

  private prune(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [id, at] of this.done) if (at < cutoff) this.done.delete(id);
  }

  private save(): void {
    this.prune();
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.done)), { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      // The in-memory store still guards this process; only a restart loses it.
      console.error(`[DEDUP] Failed to save ${this.filePath}: ${(err as Error).message}`);
    }
  }
}

/** Mandrill's webhook signature: HMAC-SHA1 over the URL and the sorted POST fields, base64 */
export function verifyMandrillSignature(webhookKey: string, url: string, params: Record<string, string>, signature: string): boolean {
  let signedData = url;
  for (const key of Object.keys(params).sort()) signedData += key + params[key];
  const expected = Buffer.from(crypto.createHmac('sha1', webhookKey).update(signedData).digest('base64'));
  const got = Buffer.from(signature);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** A webhook post is taken only with a configured key and its valid signature; an empty key is no key */
export function checkWebhook(webhookKey: unknown, url: string, params: Record<string, string>, signature: unknown): 'ok' | 'no webhook key' | 'no signature' | 'bad signature' {
  if (typeof webhookKey !== 'string' || !webhookKey) return 'no webhook key';
  if (typeof signature !== 'string' || !signature) return 'no signature';
  return verifyMandrillSignature(webhookKey, url, params, signature) ? 'ok' : 'bad signature';
}

