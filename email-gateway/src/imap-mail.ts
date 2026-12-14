/**
 * Reading one IMAP mail: its header block (addresses, ids, bounce or complaint), and its body as a
 * stream, with attachments written straight to disk (never held whole in memory) under size caps.
 */

import fs from 'fs';
import path from 'path';
import { once } from 'events';
import type { Readable } from 'stream';
import { MailParser, simpleParser, type AddressObject } from 'mailparser';
import { parseHeaderBlock, type Header } from './imap-trust.js';
import type { InboundAttachment } from './inbound-email.js';
import type { MailLimits } from './mail-config.js';

export interface ParsedHeaders {
  headers: Header[];
  from: string;
  fromName: string | null;
  to: string[];
  cc: string[];
  /** Delivered-To and X-Original-To, in header order */
  deliveredTo: string[];
  subject: string;
  messageId: string | null;
  inReplyTo: string | null;
  references: string | null;
  /** A delivery status report (bounce) or a feedback report (complaint) */
  report: 'bounce' | 'complaint' | null;
}

/** A plain address, printable ASCII only (no quotes, brackets or spaces; no text a model reads) */
const ADDRESS = /^[\x21\x23-\x3b\x3d\x3f\x41-\x7e]+@[\x21\x23-\x3b\x3d\x3f\x41-\x7e]+$/;

function addresses(a: AddressObject | AddressObject[] | undefined): string[] {
  const list = Array.isArray(a) ? a : a ? [a] : [];
  const out: string[] = [];
  const walk = (v: { address?: string; group?: any[] }[]) => {
    for (const x of v) {
      if (x.group) walk(x.group);
      else if (x.address && ADDRESS.test(x.address)) out.push(x.address.toLowerCase());
    }
  };
  for (const o of list) walk(o.value);
  return out;
}

function bareAddress(value: string): string | null {
  const v = value.trim().replace(/^<|>$/g, '').trim().toLowerCase();
  return ADDRESS.test(v) ? v : null;
}

/** Parse a header block; null when it cannot be parsed (the mail is skipped by UID). */
export async function parseHeaders(raw: Buffer): Promise<ParsedHeaders | null> {
  try {
    const text = raw.toString('utf8');
    const headers = parseHeaderBlock(text);
    if (headers.length === 0) return null;
    // The block alone, with its blank line, so the parser reads no body
    const p = await simpleParser(Buffer.concat([raw, Buffer.from('\r\n\r\n')]), { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
    const from = p.from?.value?.[0];
    const ct = p.headers.get('content-type') as { value?: string; params?: Record<string, string> } | undefined;
    const reportType = ct?.value?.toLowerCase() === 'multipart/report' ? (ct.params?.['report-type'] ?? '').toLowerCase() : '';
    const report = reportType === 'feedback-report' ? 'complaint'
      : reportType === 'delivery-status' || headers.some((h) => h.name === 'x-failed-recipients') ? 'bounce' : null;
    const refs = p.references;
    return {
      headers,
      // A quoted local part can carry any text: only a plain address is kept. Several From addresses: none is the
      // sender (trust and sender rules must not pick the first one)
      from: p.from?.value?.length === 1 ? bareAddress(from?.address ?? '') ?? '' : '',
      fromName: from?.name || null,
      to: addresses(p.to),
      cc: addresses(p.cc),
      deliveredTo: headers.filter((h) => h.name === 'delivered-to' || h.name === 'x-original-to').map((h) => bareAddress(h.value)).filter((a): a is string => !!a),
      subject: p.subject ?? '',
      messageId: p.messageId ?? null,
      inReplyTo: p.inReplyTo ?? null,
      references: Array.isArray(refs) ? refs.join(' ') : refs ?? null,
      report,
    };
  } catch {
    return null;
  }
}

export interface AliasHit { alias: string; header: 'to' | 'cc' | 'delivered-to' }

/**
 * Every configured alias found in To, then Cc, then Delivered-To / X-Original-To. Exact address
 * match, case-insensitive; never a substring. These headers are the sender's: they pick the route,
 * never the trust.
 */
export function matchAliases(p: ParsedHeaders, aliases: Set<string>): AliasHit[] {
  const hits: AliasHit[] = [];
  const seen = new Set<string>();
  const add = (list: string[], header: AliasHit['header']) => {
    for (const a of list) {
      if (aliases.has(a) && !seen.has(a)) { seen.add(a); hits.push({ alias: a, header }); }
    }
  };
  add(p.to, 'to');
  add(p.cc, 'cc');
  add(p.deliveredTo, 'delivered-to');
  return hits;
}

export interface Body {
  textBody: string | null;
  htmlBody: string | null;
  attachments: InboundAttachment[];
  /** The text or HTML body was cut at maxBodyChars */
  truncated?: boolean;
}

function cut(s: string | false | undefined, max: number): string | null {
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max)}\n[... cut at ${max} characters]` : s;
}

const longer = (s: string | false | undefined, max: number) => typeof s === 'string' && s.length > max;

/** The body took longer than its overall time limit: the server stalled (a connection problem, not the mail's) */
export class BodyTimeout extends Error {}

/**
 * Parse a message stream. Attachments are piped to files in `stageDir` (null: shadow mode, counted
 * and thrown away), each stopped at maxAttachmentBytes, and none past maxAttachments. A read that takes
 * longer than `timeoutMs` in all is stopped: every stream is destroyed and BodyTimeout thrown.
 */
export async function readBody(source: Readable, stageDir: string | null, limits: MailLimits, timeoutMs = 0): Promise<Body> {
  const parser = new MailParser({ skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
  const body: Body = { textBody: null, htmlBody: null, attachments: [] };
  const writes: Promise<void>[] = [];
  /** Open attachment streams: closed if the source fails, so no file descriptor or promise is left behind */
  const open = new Set<{ content: Readable; out: fs.WriteStream | null }>();
  let writeError: Error | null = null;

  parser.on('data', (data: any) => {
    if (data.type === 'text') {
      body.textBody = cut(data.text, limits.maxBodyChars);
      body.htmlBody = cut(data.html, limits.maxBodyChars);
      if (longer(data.text, limits.maxBodyChars) || longer(data.html, limits.maxBodyChars)) body.truncated = true;
      return;
    }
    if (data.type !== 'attachment') return;
    const content: Readable = data.content;
    const att: InboundAttachment = { name: String(data.filename || 'attachment'), type: String(data.contentType || 'application/octet-stream'), size: 0 };
    body.attachments.push(att);
    if (body.attachments.length > limits.maxAttachments) att.dropped = 'too-many';
    const file = stageDir && !att.dropped ? path.join(stageDir, `${body.attachments.length}`) : null;
    const out = file ? fs.createWriteStream(file, { mode: 0o600 }) : null;
    // A full disk or a denied write must not crash the process: record it, keep reading (the parser waits for us)
    let failed: Error | null = null;
    out?.on('error', (err) => { failed = err; writeError ??= err; });
    const entry = { content, out };
    open.add(entry);
    writes.push((async () => {
      try {
        for await (const chunk of content) {
          att.size += (chunk as Buffer).length;
          if (att.size > limits.maxAttachmentBytes && !att.dropped) att.dropped = 'too-large';
          if (out && !att.dropped && !failed && !out.write(chunk)) {
            await Promise.race([once(out, 'drain'), once(out, 'close')]).catch(() => {});
          }
        }
      } catch {
        // the source failed: readBody rejects through `done`
      } finally {
        open.delete(entry);
        if (out) {
          if (!out.destroyed) out.end();
          if (!out.closed) await once(out, 'close').catch(() => {});
          if (att.dropped || failed || out.errored) await fs.promises.rm(file!, { force: true });
          else att.stagedPath = file!;
        }
        data.release();
      }
    // A failed cleanup must not be an unhandled rejection (it would end the process): the read fails with it
    })().catch((err) => { writeError ??= err; }));
  });

  let timer: NodeJS.Timeout | undefined;
  let fail!: (err: Error) => void;
  // Listeners go on before the first await: a stream that fails while the staging folder is made must not be missed
  const done = new Promise<void>((resolve, reject) => {
    let stopped = false;
    fail = (err: Error) => {
      if (stopped) return;
      stopped = true;
      source.unpipe(parser);
      source.destroy();
      parser.destroy(err);
      for (const e of open) { e.content.destroy(err); e.out?.destroy(); }
      reject(err);
    };
    parser.once('end', resolve);
    // `on`, never `once`: destroying the parser emits its error again, and an 'error' with no listener ends the process
    parser.on('error', fail);
    source.on('error', fail);
    // Closed without its end (destroyed by the mail library): never taken for a whole message
    source.once('close', () => { if (!source.readableEnded) fail(source.errored ?? new Error('message stream closed before its end')); });
    if (timeoutMs > 0) timer = setTimeout(() => fail(new BodyTimeout(`message body not read within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
  });
  done.catch(() => {}); // awaited below; a failure during mkdir must not be an unhandled rejection
  try {
    if (stageDir) await fs.promises.mkdir(stageDir, { recursive: true, mode: 0o700 });
    if (source.errored) throw source.errored;
    if (source.destroyed && !source.readableEnded) throw new Error('message stream closed before its end');
    source.pipe(parser);
    await done;
  } catch (err) {
    fail(err as Error);
    throw err;
  } finally {
    clearTimeout(timer);
    await Promise.all(writes);
  }
  if (writeError) throw writeError;
  return body;
}
