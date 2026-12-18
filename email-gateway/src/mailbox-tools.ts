/**
 * One-shot commands for AI Maestro's Settings → Email page (G6 a and c). They need no running server, no
 * routing.yaml and no credentials file: everything comes from the flags, and the mailbox password from stdin
 * (never a flag: flags show in the process list). With --credential-stdin, stdin holds one credentials entry as JSON
 * instead: {username, app_password} or {username, oauth: {provider, client_id, client_secret?, refresh_token,
 * tenant?}} (G1); --user may then be left out. A refresh token the provider rotates is written to TOKEN_UPDATES_FD
 * as {"credential":"stdin","refresh_token":"..."}. The result is one JSON object on stdout; exit 0 when the command
 * ran (the JSON says what it found), 1 when it failed (`ok: false`, `error` a code, `message` without the password),
 * 2 for a usage error.
 *
 *   --check-mailbox --host <imap host> [--port 993] --user <login> [--folder INBOX] [--domain <own domain>] [--headers 200]
 *     Signs in, lists folders, EXAMINEs the folder and the special-use spam folder (UIDVALIDITY, UIDNEXT), reads the
 *     header blocks (BODY.PEEK[HEADER], never a body) of the newest N mails, signs out. Changes nothing.
 *
 *   --test-send <alias> --host <imap host> [--port 993] --smtp-host <host> [--smtp-port 465] [--smtp-security tls|starttls] --user <login>
 *               [--from-name <name>] [--signature <text>] [--wait-seconds 60]
 *     Sends one mail from the alias to the mailbox itself, finds it by Message-ID in the folder or the spam folder,
 *     returns the From it arrived with, and makes sure a copy is in \Sent (the same step as every send, G12: one
 *     APPEND when the provider kept none).
 */

import { randomUUID } from 'crypto';
import { ImapFlowMailbox, isAuthFailure, type ImapAccount, type ImapTestOptions } from './imap-client.js';
import { parseHeaders } from './imap-mail.js';
import { authenticated, ourAuthResults, seenAuthservIds } from './imap-trust.js';
import { buildMail, credentialSecrets, newMessageId, sendViaSmtp, SmtpSendError, type SmtpServer } from './smtp.js';
import { defaultSmtpSecurity, parseMailboxCredentials } from './mail-config.js';
import { OAUTH_REVOKED } from './oauth.js';
import { ensureSentCopy, rawMessage, SentCopyMailbox, type SentCopy } from './sent-copy.js';
import { withSender } from './outbound.js';
import { errLineWithout } from './log-hygiene.js';

const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
const HOST = /^[A-Za-z0-9.-]{1,253}$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const MAX_HEADERS = 1000;
const HEADER_BYTES = 256 * 1024;

export interface CheckInput { account: ImapAccount; folder: string; domain: string; headers: number }
export interface TestSendInput {
  account: ImapAccount; smtp: SmtpServer; alias: string; to: string;
  fromName: string | null; signature: string | null; folder: string; waitMs: number;
}

export type ToolResult = Record<string, unknown> & { ok: boolean };

class UsageError extends Error {}

const domainOf = (a: string) => a.slice(a.lastIndexOf('@') + 1).toLowerCase();

/** A failure as the page reads it: a code it maps to words, and the library's message without the password */
export function failure(err: unknown, secrets: string | string[], stage?: string): ToolResult {
  const msg = errLineWithout(err, secrets);
  const e = { code: (err as { kind?: unknown })?.kind ?? (err as { code?: unknown })?.code ?? /^(oauth-error|oauth-network):/.exec(msg)?.[1] };
  // SmtpSendError keeps the message only: a refused SMTP login is read from its text (535, "Invalid login")
  const error = e?.code === OAUTH_REVOKED || msg.startsWith(`${OAUTH_REVOKED}:`) ? OAUTH_REVOKED
    : e?.code === 'oauth-error' || e?.code === 'oauth-network' ? String(e.code)
    : isAuthFailure(err) || e?.code === 'EAUTH' || /\b535\b|invalid login|authentication failed/i.test(msg) ? 'login-refused'
    : /too many (simultaneous )?connections|too many login/i.test(msg) ? 'too-many-connections'
      : /certificate|self[- ]signed|wrong version number|handshake|\bTLS\b/i.test(msg) || e?.code === 'ETLS' ? 'tls-error'
        : ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'ESOCKET', 'ECONNECTION'].includes(String(e?.code)) || /timed? ?out/i.test(msg) ? 'network-error'
          : 'error';
  return { ok: false, ...(stage ? { stage } : {}), error, message: msg };
}

/** --check-mailbox (G6 a) */
export async function checkMailbox(input: CheckInput, test: ImapTestOptions = {}): Promise<ToolResult> {
  const c = new ImapFlowMailbox(input.account, test);
  try {
    await c.connect();
    const folders = await c.folders();
    const spamPath = folders.find((f) => f.specialUse === '\\Junk')?.path ?? null;
    const sentPath = folders.find((f) => f.specialUse === '\\Sent')?.path ?? null;
    if (!folders.some((f) => f.path === input.folder)) return { ok: false, error: 'folder-missing', message: `no folder ${input.folder}` };
    const spam = spamPath ? await c.openFolder(spamPath) : null;
    const box = await c.openFolder(input.folder);
    const uids = await c.uidsAfter(0, Number.MAX_SAFE_INTEGER);
    const items = await c.fetchHeaders(uids.slice(-input.headers), HEADER_BYTES);

    const topIds = new Map<string, number>();
    const addresses = new Map<string, number>();
    const own: Array<{ from: string; headers: Awaited<ReturnType<typeof parseHeaders>> }> = [];
    let read = 0;
    for (const item of items) {
      const p = item.header ? await parseHeaders(item.header) : null;
      if (!p) continue;
      read++;
      const top = seenAuthservIds(p.headers)[0];
      if (top) topIds.set(top, (topIds.get(top) ?? 0) + 1);
      // Each address once per mail: the count is "mails that reached it"
      for (const a of new Set([...p.to, ...p.cc, ...p.deliveredTo])) {
        if (domainOf(a) === input.domain) addresses.set(a, (addresses.get(a) ?? 0) + 1);
      }
      if (p.from && domainOf(p.from) === input.domain) own.push({ from: p.from, headers: p });
    }
    const authservIds = [...topIds.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id, mails]) => ({ id, mails }));
    const likely = authservIds[0]?.id ?? null;
    const ownAuthenticated = likely ? own.filter((m) => authenticated(ourAuthResults(m.headers!.headers, likely), m.from) !== null).length : 0;
    return {
      ok: true,
      folder: { path: input.folder, messages: uids.length, uidValidity: box.uidValidity, uidNext: box.uidNext },
      folders: folders.map((f) => f.path),
      spam: spam ? { path: spamPath, uidValidity: spam.uidValidity, uidNext: spam.uidNext } : null,
      sent: sentPath ? { path: sentPath } : null,
      headersRead: read,
      authservIds,
      ownDomain: input.domain,
      // Mail from the own domain that the most frequent authserv-id vouched for (operator_senders needs it)
      ownDomainMail: { mails: own.length, authenticated: ownAuthenticated, authservId: likely },
      addresses: [...addresses.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([address, mails]) => ({ address, mails })),
    };
  } catch (err) {
    return failure(err, credentialSecrets(input.account), 'imap'); // read now: a refresh may have added tokens
  } finally {
    await c.close();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const POLL_MS = 3_000;

/** --test-send (G6 c) */
export async function testSend(input: TestSendInput, test: ImapTestOptions = {}, pollMs = POLL_MS, sentRecheckMs?: number): Promise<ToolResult> {
  // Read at error time: a refresh adds the access token and may rotate the refresh token
  const secrets = () => credentialSecrets(input.account);
  const messageId = newMessageId(input.alias);
  const subject = `AI Maestro send test ${randomUUID().slice(0, 8)}`;
  const reply = {
    from: input.alias, to: input.to, subject,
    body: `A test mail from the AI Maestro email gateway: it checks that ${input.alias} can send. You can delete it.`,
  };
  const mail = { ...buildMail(withSender(reply, input), messageId), date: new Date() };
  try {
    await sendViaSmtp(input.smtp, { user: input.account.username, pass: input.account.password, token: input.account.token }, mail);
  } catch (err) {
    return { ...failure(err, secrets(), 'smtp'), ...(err instanceof SmtpSendError && /\b5\d\d\b/.test(err.message) ? { refused: true } : {}) };
  }

  const c = new SentCopyMailbox(input.account, test);
  try {
    await c.connect();
    const spamPath = await c.specialUse('\\Junk');
    let arrived: { folder: string; from: string | null; fromName: string | null } | null = null;
    for (const deadline = Date.now() + input.waitMs; !arrived;) {
      for (const folder of [input.folder, ...(spamPath ? [spamPath] : [])]) {
        await c.openFolder(folder);
        const [uid] = await c.searchMessageId(messageId);
        if (uid === undefined) continue;
        const [item] = await c.fetchHeaders([uid], HEADER_BYTES);
        const p = item?.header ? await parseHeaders(item.header) : null;
        arrived = { folder, from: p?.from || null, fromName: p?.fromName ?? null };
        break;
      }
      if (arrived || Date.now() >= deadline) break;
      await sleep(pollMs);
    }
    let sentCopy: SentCopy;
    let sentCopyError: string | undefined;
    try {
      sentCopy = await ensureSentCopy(c, () => rawMessage(mail), messageId, sentRecheckMs === undefined ? {} : { recheckMs: sentRecheckMs });
    } catch (err) {
      sentCopy = 'failed';
      sentCopyError = errLineWithout(err, secrets());
    }
    return {
      ok: true,
      alias: input.alias,
      messageId,
      arrived: arrived
        ? { found: true, folder: arrived.folder, from: arrived.from, fromName: arrived.fromName, fromIsAlias: arrived.from === input.alias }
        : { found: false, folder: null, from: null, fromName: null, fromIsAlias: false },
      sentCopy,
      ...(sentCopyError ? { sentCopyError } : {}),
    };
  } catch (err) {
    return { ...failure(err, secrets(), 'imap'), sent: true, messageId };
  } finally {
    await c.close();
  }
}

// --- command line ---

const FLAGS: Record<string, string[]> = {
  '--check-mailbox': ['--host', '--port', '--user', '--folder', '--domain', '--headers'],
  '--test-send': ['--host', '--port', '--smtp-host', '--smtp-port', '--smtp-security', '--user', '--from-name', '--signature', '--folder', '--wait-seconds'],
};

export function isToolCommand(argv: string[]): boolean {
  return argv.some((a) => a in FLAGS);
}

function intFlag(v: string | undefined, fallback: number, name: string, min: number, max: number): number {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

/** A flag with no value: stdin holds one credentials entry as JSON (G1), not a bare password */
const CREDENTIAL_STDIN = '--credential-stdin';

/** Flags to inputs; every value checked (they become IMAP and SMTP arguments and mail headers) */
export function parseToolArgs(argv: string[], stdin: string): { kind: 'check'; input: CheckInput } | { kind: 'send'; input: TestSendInput } {
  const cmd = argv.find((a) => a in FLAGS);
  if (!cmd || argv.filter((a) => a in FLAGS).length > 1) throw new UsageError('give one of --check-mailbox or --test-send');
  const f: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check-mailbox') continue;
    if (a === CREDENTIAL_STDIN) {
      if (a in f) throw new UsageError(`${a} given twice`);
      f[a] = '';
      continue;
    }
    if (!a.startsWith('--') || !(a === '--test-send' || FLAGS[cmd].includes(a))) throw new UsageError(`unknown argument ${a.startsWith('--') ? a : '(a value without a flag)'}`);
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`);
    if (CONTROL.test(v)) throw new UsageError(`${a}: control character`);
    if (a in f) throw new UsageError(`${a} given twice`);
    f[a] = v;
  }
  let login: { username: string | undefined; password: string; token?: ImapAccount['token'] };
  if (CREDENTIAL_STDIN in f) {
    let entry: unknown;
    // The parser's message would quote the secret: never shown
    try { entry = JSON.parse(stdin); } catch { throw new UsageError(`${CREDENTIAL_STDIN}: stdin is not JSON`); }
    const c = parseMailboxCredentials({ stdin: entry }).stdin;
    if (!c) throw new UsageError(`${CREDENTIAL_STDIN}: stdin must be {username, app_password} or {username, oauth: {provider, client_id, client_secret?, refresh_token, tenant?}}`);
    if (f['--user'] !== undefined && f['--user'] !== c.username) throw new UsageError('--user and the username on stdin differ');
    login = { username: c.username, password: c.password, ...(c.token ? { token: c.token } : {}) };
  } else {
    if (!stdin) throw new UsageError('the mailbox password goes on stdin');
    login = { username: f['--user'], password: stdin };
  }
  const host = (name: string, required = true) => {
    const v = f[name];
    if (v === undefined && !required) return undefined;
    if (!v || !HOST.test(v)) throw new UsageError(`${name} must be a host name`);
    return v;
  };
  const user = login.username;
  if (!user) throw new UsageError('--user is required');
  const account: ImapAccount = { host: host('--host')!, port: intFlag(f['--port'], 993, '--port', 1, 65535), username: user, password: login.password, ...(login.token ? { token: login.token } : {}) };
  const folder = f['--folder'] ?? 'INBOX';
  if (cmd === '--check-mailbox') {
    const domain = (f['--domain'] ?? (ADDRESS.test(user) ? domainOf(user) : '')).toLowerCase();
    if (!domain || !HOST.test(domain) || !domain.includes('.')) throw new UsageError('--domain is required when --user is not an email address');
    return { kind: 'check', input: { account, folder, domain, headers: intFlag(f['--headers'], 200, '--headers', 1, MAX_HEADERS) } };
  }
  const alias = (f['--test-send'] ?? '').toLowerCase();
  if (!ADDRESS.test(alias)) throw new UsageError('--test-send needs the alias address');
  // Only to the mailbox itself (its login): the test never mails anyone else
  const to = user.toLowerCase();
  if (!ADDRESS.test(to)) throw new UsageError('--user must be the mailbox address for --test-send');
  const smtpPort = intFlag(f['--smtp-port'], 465, '--smtp-port', 1, 65535);
  const security = f['--smtp-security'];
  if (security !== undefined && security !== 'tls' && security !== 'starttls') throw new UsageError('--smtp-security must be tls or starttls');
  const smtpSecurity = security ?? defaultSmtpSecurity(smtpPort);
  const text = (name: string, max: number) => {
    const v = f[name]?.trim();
    if (v === undefined) return null;
    if (!v || v.length > max) throw new UsageError(`${name} must be 1 to ${max} characters`);
    return v;
  };
  return {
    kind: 'send',
    input: {
      account, smtp: { host: host('--smtp-host')!, port: smtpPort, security: smtpSecurity },
      alias, to, fromName: text('--from-name', 100), signature: text('--signature', 500), folder,
      waitMs: intFlag(f['--wait-seconds'], 60, '--wait-seconds', 1, 600) * 1000,
    },
  };
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

/** Run one command, print its JSON, exit. Never prints the password. */
export async function runTool(argv: string[]): Promise<void> {
  let printed = false;
  const print = (r: ToolResult, code: number) => {
    if (printed) return;
    printed = true;
    process.stdout.write(JSON.stringify(r) + '\n', () => process.exit(code));
  };
  // A caller or server that never answers must not leave AI Maestro waiting (armed before stdin is read)
  const timeout = (ms: number) => setTimeout(() => print({ ok: false, error: 'timeout', message: `no answer in ${ms / 1000} s` }, 1), ms).unref();
  const timer = timeout(120_000);
  let account: ImapAccount | undefined;
  try {
    const parsed = parseToolArgs(argv, await readStdin());
    account = parsed.input.account;
    if (parsed.kind === 'send') { clearTimeout(timer); timeout(parsed.input.waitMs + 120_000); }
    const r = parsed.kind === 'check' ? await checkMailbox(parsed.input) : await testSend(parsed.input);
    print(r, r.ok ? 0 : 1);
  } catch (err) {
    if (err instanceof UsageError) print({ ok: false, error: 'usage', message: err.message }, 2);
    else print(failure(err, account ? credentialSecrets(account) : []), 1);
  }
}
