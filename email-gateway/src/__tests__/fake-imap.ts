/**
 * A small scripted IMAP server over TLS for the real client (imapflow), on loopback only.
 * It speaks the commands a read-only poll needs (CAPABILITY, LOGIN, LIST, EXAMINE, UID SEARCH,
 * UID FETCH with BODY.PEEK, LOGOUT) and records every command. Anything that could change the
 * mailbox (SELECT, STORE, COPY, MOVE, EXPUNGE, APPEND, a non-PEEK body fetch, ...) is answered NO
 * and recorded in `violations`, which the tests assert is empty.
 *
 * The TLS key and certificate in fixtures/ are a self-signed pair made for these tests only
 * (CN=localhost, never used anywhere else).
 */

import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';

const here = path.dirname(fileURLToPath(import.meta.url));
export const TEST_CA = fs.readFileSync(path.join(here, 'fixtures', 'test-imap-cert.pem'));
const TEST_KEY = fs.readFileSync(path.join(here, 'fixtures', 'test-imap-key.pem'));

export interface FakeMessage { uid: number; raw: Buffer }
export interface FakeFolder { uidValidity: number; uidNext?: number; specialUse?: string; messages: FakeMessage[] }

export interface FakeImapOptions {
  user?: string;
  pass?: string;
  folders: Record<string, FakeFolder>;
  debug?: boolean;
  /** A full-message fetch past its first chunk: send half the chunk, then drop the connection */
  dropMidFetch?: boolean;
  /** A full-message fetch past its first chunk: send half the chunk, then answer nothing more on this connection */
  stallMidFetch?: boolean;
  /** The Sent copy (G12): APPEND to an existing folder is taken and recorded in `appended`, not a violation */
  appendable?: boolean;
  /** XOAUTH2 (G1): advertise AUTH=XOAUTH2 and SASL-IR, and take these access tokens (each seen one is in `tokensSeen`) */
  accessTokens?: string[];
}

const STOP = Symbol('stop');
const MUTATING = /^(SELECT|STORE|COPY|MOVE|EXPUNGE|APPEND|DELETE|RENAME|CREATE|SUBSCRIBE|UNSUBSCRIBE|SETACL|IDLE)$/;

export async function fakeImap(opts: FakeImapOptions) {
  const commands: string[] = [];
  const violations: string[] = [];
  const appended: Array<{ folder: string; flags: string; raw: Buffer }> = [];
  let logins = 0;
  const tokensSeen: string[] = [];
  const caps = `IMAP4rev1 LITERAL+${opts.accessTokens ? ' AUTH=XOAUTH2 SASL-IR' : ''}`;

  const server = tls.createServer({ key: TEST_KEY, cert: TEST_CA }, (sock) => {
    let selected: FakeFolder | null = null;
    let stalled = false;
    let buf = Buffer.alloc(0);
    let authFailTag: string | null = null;
    const send = (s: string | Buffer) => {
      if (opts.debug) console.error('S:', String(s).slice(0, 200));
      sock.write(s);
    };
    send(`* OK [CAPABILITY ${caps}] fake IMAP ready\r\n`);

    const literal = (b: Buffer) => Buffer.concat([Buffer.from(`{${b.length}}\r\n`), b]);

    const fetchItems = (tag: string, set: string, itemsRaw: string) => {
      const items = itemsRaw.toUpperCase();
      if (/\bBODY\[|\bBINARY\[|\bRFC822\b(?!\.)|\bRFC822\.TEXT\b/.test(items.replace(/BODY\.PEEK\[|BINARY\.PEEK\[/g, ''))) {
        violations.push(`non-PEEK fetch: ${itemsRaw}`);
        return send(`${tag} NO not allowed here\r\n`);
      }
      const uids = new Set<number>();
      for (const part of set.split(',')) {
        const [a, b] = part.split(':');
        const max = Math.max(0, ...selected!.messages.map((m) => m.uid));
        const lo = Number(a);
        const hi = b === undefined ? lo : b === '*' ? max : Number(b);
        for (const m of selected!.messages) if (m.uid >= Math.min(lo, hi) && m.uid <= Math.max(lo, hi)) uids.add(m.uid);
      }
      try {
      selected!.messages.forEach((m, i) => {
        if (!uids.has(m.uid)) return;
        const parts: Buffer[] = [Buffer.from(`* ${i + 1} FETCH (UID ${m.uid}`)];
        if (items.includes('RFC822.SIZE')) parts.push(Buffer.from(` RFC822.SIZE ${m.raw.length}`));
        if (items.includes('FLAGS')) parts.push(Buffer.from(' FLAGS ()'));
        const re = /BODY\.PEEK\[([A-Z0-9.]*)\](?:<(\d+)\.(\d+)>)?/g;
        let mm: RegExpExecArray | null;
        while ((mm = re.exec(items))) {
          const section = mm[1];
          let data: Buffer;
          if (section === 'HEADER') {
            const end = m.raw.indexOf('\r\n\r\n');
            data = end >= 0 ? m.raw.subarray(0, end + 4) : m.raw;
          } else if (section === '') {
            data = m.raw;
          } else if (section === 'TEXT') {
            const end = m.raw.indexOf('\r\n\r\n');
            data = end >= 0 ? m.raw.subarray(end + 4) : Buffer.alloc(0);
          } else {
            violations.push(`unexpected section ${section}`);
            data = Buffer.alloc(0);
          }
          let origin = '';
          if (mm[2] !== undefined) {
            const start = Number(mm[2]);
            data = data.subarray(start, start + Number(mm[3]));
            origin = `<${start}>`;
            if (section === '' && start > 0 && (opts.dropMidFetch || opts.stallMidFetch)) {
              // Mid-message: half a literal, then the connection drops or goes silent
              send(Buffer.concat([...parts, Buffer.from(` BODY[]${origin} {${data.length}}\r\n`), data.subarray(0, data.length >> 1)]));
              if (opts.dropMidFetch) sock.destroy();
              else stalled = true;
              throw STOP;
            }
          }
          parts.push(Buffer.from(` BODY[${section}]${origin} `), literal(data));
        }
        parts.push(Buffer.from(')\r\n'));
        send(Buffer.concat(parts));
      });
      } catch (e) {
        if (e === STOP) return;
        throw e;
      }
      send(`${tag} OK FETCH completed\r\n`);
    };

    const handle = (line: string) => {
      if (opts.debug) console.error('C:', line.slice(0, 200));
      if (stalled) return;
      // XOAUTH2 failure: the client answers the error continuation with an empty line, then gets NO
      if (authFailTag !== null) { const t = authFailTag; authFailTag = null; return send(`${t} NO [AUTHENTICATIONFAILED] invalid token\r\n`); }
      const m = /^(\S+)\s+(\S+)\s*(.*)$/.exec(line);
      if (!m) return;
      const [, tag, cmdRaw, rest] = m;
      let cmd = cmdRaw.toUpperCase();
      let args = rest;
      let uidCmd = false;
      if (cmd === 'UID') {
        const mm = /^(\S+)\s*(.*)$/.exec(rest)!;
        cmd = mm[1].toUpperCase();
        args = mm[2];
        uidCmd = true;
      }
      commands.push(`${uidCmd ? 'UID ' : ''}${cmd} ${cmd === 'LOGIN' || cmd === 'AUTHENTICATE' ? '***' : args}`.trim());
      if (cmd === 'AUTHENTICATE' && opts.accessTokens) {
        const [mech, b64 = ''] = args.split(/\s+/);
        const fields = Buffer.from(b64, 'base64').toString('utf8').split('\x01');
        const user = fields.find((x) => x.startsWith('user='))?.slice(5);
        const tok = fields.find((x) => x.startsWith('auth=Bearer '))?.slice(12) ?? '';
        tokensSeen.push(tok);
        if (mech.toUpperCase() === 'XOAUTH2' && user === (opts.user ?? 'desk@acme.example') && opts.accessTokens.includes(tok)) {
          logins++;
          return send(`${tag} OK [CAPABILITY ${caps}] authenticated\r\n`);
        }
        authFailTag = tag;
        return send(`+ ${Buffer.from('{"status":"401","schemes":"bearer"}').toString('base64')}\r\n`);
      }
      if (cmd === 'APPEND' && opts.appendable) {
        // The literal was folded into the line as a JSON string (see the reader below)
        const am = /^("(?:[^"\\]|\\.)*"|\S+)\s+(?:\(([^)]*)\)\s+)?("(?:[^"\\]|\\.)*")$/s.exec(args.trim());
        const folder = am ? am[1].replace(/^"|"$/g, '') : '';
        const f = opts.folders[folder];
        if (!am || !f) { violations.push(`APPEND ${args.slice(0, 80)}`); return send(`${tag} NO [TRYCREATE] no such folder\r\n`); }
        const raw = Buffer.from(JSON.parse(am[3]) as string, 'utf8');
        const uid = f.uidNext ?? Math.max(0, ...f.messages.map((x) => x.uid)) + 1;
        f.messages.push({ uid, raw });
        f.uidNext = uid + 1;
        appended.push({ folder, flags: am[2] ?? '', raw });
        return send(`${tag} OK [APPENDUID ${f.uidValidity} ${uid}] APPEND completed\r\n`);
      }
      if (MUTATING.test(cmd)) {
        violations.push(`${uidCmd ? 'UID ' : ''}${cmd} ${args}`);
        return send(`${tag} NO not allowed here\r\n`);
      }
      switch (cmd) {
        case 'CAPABILITY':
          send(`* CAPABILITY ${caps}\r\n`);
          return send(`${tag} OK done\r\n`);
        case 'LOGIN': {
          const parts = args.match(/"(?:[^"\\]|\\.)*"|\S+/g) ?? [];
          const unq = (s: string) => s.replace(/^"|"$/g, '').replace(/\\(.)/g, '$1');
          if (unq(parts[0] ?? '') === (opts.user ?? 'desk@acme.example') && unq(parts[1] ?? '') === (opts.pass ?? 'pw')) {
            logins++;
            return send(`${tag} OK [CAPABILITY IMAP4rev1 LITERAL+] logged in\r\n`);
          }
          return send(`${tag} NO [AUTHENTICATIONFAILED] invalid credentials\r\n`);
        }
        case 'LSUB':
          return send(`${tag} OK done\r\n`);
        case 'LIST': {
          if (/""\s+""$/.test(args.trim())) {
            send('* LIST (\\Noselect) "/" ""\r\n');
            return send(`${tag} OK done\r\n`);
          }
          for (const [name, f] of Object.entries(opts.folders)) {
            send(`* LIST (\\HasNoChildren${f.specialUse ? ` ${f.specialUse}` : ''}) "/" "${name}"\r\n`);
          }
          return send(`${tag} OK done\r\n`);
        }
        case 'EXAMINE': {
          const name = args.trim().replace(/^"|"$/g, '');
          const f = opts.folders[name];
          if (!f) return send(`${tag} NO no such folder\r\n`);
          selected = f;
          const uidNext = f.uidNext ?? Math.max(0, ...f.messages.map((x) => x.uid)) + 1;
          send(`* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n* ${f.messages.length} EXISTS\r\n* 0 RECENT\r\n`);
          send(`* OK [UIDVALIDITY ${f.uidValidity}] UIDs valid\r\n* OK [UIDNEXT ${uidNext}] next\r\n* OK [PERMANENTFLAGS ()] read-only\r\n`);
          return send(`${tag} OK [READ-ONLY] EXAMINE completed\r\n`);
        }
        case 'SEARCH': {
          if (!selected) return send(`${tag} BAD no folder\r\n`);
          let found: number[] = [];
          const u = /UID\s+(\d+):(\*|\d+)/i.exec(args);
          const h = /HEADER\s+MESSAGE-ID\s+"?([^"]+)"?/i.exec(args);
          if (u) {
            const lo = Number(u[1]);
            const max = Math.max(0, ...selected.messages.map((x) => x.uid));
            const hi = u[2] === '*' ? max : Number(u[2]);
            found = selected.messages.map((x) => x.uid).filter((x) => x >= Math.min(lo, hi) && x <= Math.max(lo, hi));
          } else if (h) {
            found = selected.messages.filter((x) => new RegExp(`^Message-ID:\\s*${h[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'im').test(x.raw.toString())).map((x) => x.uid);
          } else {
            found = selected.messages.map((x) => x.uid);
          }
          const seqOrUid = uidCmd ? found : found.map((x) => selected!.messages.findIndex((y) => y.uid === x) + 1);
          send(`* SEARCH${seqOrUid.length ? ' ' + seqOrUid.join(' ') : ''}\r\n`);
          return send(`${tag} OK SEARCH completed\r\n`);
        }
        case 'FETCH': {
          if (!selected) return send(`${tag} BAD no folder\r\n`);
          if (!uidCmd) { violations.push(`FETCH by sequence: ${args}`); return send(`${tag} NO use UID FETCH\r\n`); }
          const mm = /^(\S+)\s+\((.*)\)$/.exec(args.trim()) ?? /^(\S+)\s+(.*)$/.exec(args.trim());
          return fetchItems(tag, mm![1], mm![2]);
        }
        case 'NOOP':
        case 'CHECK':
          return send(`${tag} OK done\r\n`);
        case 'LOGOUT':
          send('* BYE bye\r\n');
          send(`${tag} OK LOGOUT completed\r\n`);
          return sock.end();
        default:
          return send(`${tag} BAD unknown command\r\n`);
      }
    };

    sock.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const i = buf.indexOf('\r\n');
        if (i < 0) return;
        let line = buf.subarray(0, i).toString('utf8');
        // A command with a literal: {n} or {n+} at the end of the line
        const lit = /\{(\d+)(\+?)\}$/.exec(line);
        if (lit) {
          const n = Number(lit[1]);
          if (buf.length < i + 2 + n) {
            if (!lit[2]) send('+ go ahead\r\n');
            return;
          }
          line = line.slice(0, lit.index) + JSON.stringify(buf.subarray(i + 2, i + 2 + n).toString('utf8'));
          buf = buf.subarray(i + 2 + n);
          // the rest of the command line follows the literal
          const j = buf.indexOf('\r\n');
          if (j < 0) return;
          line += buf.subarray(0, j).toString('utf8');
          buf = buf.subarray(j + 2);
          handle(line);
          continue;
        }
        buf = buf.subarray(i + 2);
        handle(line);
      }
    });
    sock.on('error', () => {});
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    folders: opts.folders,
    options: opts,
    commands,
    violations,
    appended,
    tokensSeen,
    get logins() { return logins; },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** A raw RFC 822 message. */
export function rawMail(o: {
  from?: string; to?: string; cc?: string; subject?: string; messageId?: string; ar?: string[]; extra?: string[];
  body?: string; attachment?: { name: string; content: Buffer };
}): Buffer {
  const head = [
    ...(o.ar ?? []).map((v) => `Authentication-Results: ${v}`),
    `From: ${o.from ?? 'buyer@outside.example'}`,
    `To: ${o.to ?? 'sales@acme.example'}`,
    ...(o.cc ? [`Cc: ${o.cc}`] : []),
    `Subject: ${o.subject ?? 'Hello'}`,
    `Message-ID: ${o.messageId ?? `<${Math.random().toString(36).slice(2)}@outside.example>`}`,
    'MIME-Version: 1.0',
    ...(o.extra ?? []),
  ];
  if (!o.attachment) {
    return Buffer.from([...head, 'Content-Type: text/plain; charset=utf-8', '', o.body ?? 'Body text', ''].join('\r\n'));
  }
  const b64 = o.attachment.content.toString('base64').replace(/.{76}/g, '$&\r\n');
  return Buffer.from([
    ...head, 'Content-Type: multipart/mixed; boundary="b1"', '',
    '--b1', 'Content-Type: text/plain; charset=utf-8', '', o.body ?? 'Body text',
    '--b1', `Content-Type: application/octet-stream; name="${o.attachment.name}"`, `Content-Disposition: attachment; filename="${o.attachment.name}"`,
    'Content-Transfer-Encoding: base64', '', b64,
    '--b1--', '',
  ].join('\r\n'));
}
