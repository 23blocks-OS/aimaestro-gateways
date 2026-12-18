/**
 * Email Gateway Configuration (AMP Protocol)
 *
 * Loads config from:
 * - .env file (port, AMP credentials, Mandrill keys)
 * - credentials.yaml (Mandrill API key + webhook keys)
 * - routing.yaml (email→agent mapping)
 *
 * On first boot without AMP_API_KEY, triggers auto-registration.
 */

import { readFileSync, existsSync, realpathSync, statSync, fstatSync, openSync, closeSync } from 'fs';
import { resolve, dirname, relative, isAbsolute, sep, basename, join } from 'path';
import dotenv from 'dotenv';
import { parse as parseYaml } from 'yaml';
import { bootstrapAMP } from './amp-bootstrap.js';
import { hasSigningKey } from './amp-sign.js';
import { parseAttachmentOrigins } from './amp-attachments.js';
import { smtpMode } from './smtp.js';
import { parseSpamDropScore } from './inbound-guard.js';
import type { GatewayConfig } from './types.js';
import { APP_ROOT } from './app-root.js';
import { ConfigError, parseMailboxCredentials, parseMailMode, parsePlatform, parseRouting, requireCredentials, type MailMode, type RoutingConfig } from './mail-config.js';

// Try multiple .env locations
const envCandidates = [
  resolve(APP_ROOT, '.env'),
  resolve(APP_ROOT, '.env.local'),
];
for (const envPath of envCandidates) {
  if (existsSync(envPath)) {
    dotenv.config({ path: envPath });
    break;
  }
}

function loadYamlFile(path: string, secret = false): any {
  let content: string;
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (err: any) {
    if (err.code === 'ENOENT') {
      console.warn(`[CONFIG] File not found: ${path}`);
      return null;
    }
    throw err;
  }
  try {
    // One open file for the mode check and the read: a file swapped between the two is never read unchecked
    if (secret) requirePrivateMode(path, fd);
    content = readFileSync(fd, 'utf-8');
  } finally {
    closeSync(fd);
  }
  return parseYamlText(content, path);
}

/** YAML text to data; an error names the line only, never its text */
export function parseYamlText(content: string, label: string): any {
  try {
    // Warnings off too: the parser prints them with the source line quoted, a secret in the credentials file
    return parseYaml(content, { logLevel: 'error' });
  } catch (err: any) {
    // The parser's message quotes the source line, which in the credentials file is a secret: the line number only
    const line = err?.linePos?.[0]?.line;
    throw new Error(`${label} is not valid YAML${line ? ` (line ${line})` : ''}`);
  }
}

/**
 * The credentials as JSON (the credentials file's shape) from an inherited descriptor (G2): read to its end once, at
 * start, then closed. Errors never quote the content: JSON.parse's own message shows part of the text.
 */
export function readCredentialsFd(raw: string): Record<string, unknown> {
  const v = raw.trim();
  if (!/^\d+$/.test(v) || Number(v) < 3) throw new Error('CREDENTIALS_FD must be a descriptor number of 3 or more');
  const fd = Number(v);
  let text: string;
  try {
    text = readFileSync(fd, 'utf-8');
  } catch (err) {
    throw new Error(`CREDENTIALS_FD ${fd} could not be read (${(err as NodeJS.ErrnoException)?.code ?? 'error'})`);
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new Error(`CREDENTIALS_FD ${fd} is not valid JSON`); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`CREDENTIALS_FD ${fd} must hold a JSON object`);
  return data as Record<string, unknown>;
}

/** A secret file (spec 3.9: mode 0600) that others may read or change stops the start; the mode, never the content */
export function requirePrivateMode(path: string, fd?: number): void {
  if (process.platform === 'win32') return;
  const mode = (fd === undefined ? statSync(path) : fstatSync(fd)).mode & 0o777;
  if (mode & 0o077) throw new Error(`${path} is open to other users (mode ${mode.toString(8)}): run chmod 600 on it`);
}

/**
 * Resolve the AMP inbox directory from the .index.json file.
 */
function resolveInboxDir(agentAddress: string): string {
  const agentsDir = resolve(process.env.HOME || '/root', '.agent-messaging', 'agents');
  const indexPath = resolve(agentsDir, '.index.json');

  try {
    const index = JSON.parse(readFileSync(indexPath, 'utf-8'));
    const agentName = agentAddress.split('@')[0];

    // Try by name first, then check if value is a UUID
    const agentId = index[agentName];
    if (agentId) {
      const inboxDir = resolve(agentsDir, agentId, 'messages', 'inbox');
      if (existsSync(inboxDir)) return inboxDir;
    }
  } catch { /* Index not found */ }

  return '';
}

export async function loadConfig(): Promise<GatewayConfig> {
  const maestroUrl = checkMaestroUrl(process.env.AMP_MAESTRO_URL || process.env.AIMAESTRO_URL || 'http://127.0.0.1:23000');

  // Load credentials: from an inherited descriptor (G2, no secrets file on disk) or from the file
  const credentialsPath = process.env.CREDENTIALS_FD?.trim()
    ? `CREDENTIALS_FD ${process.env.CREDENTIALS_FD.trim()}`
    : process.env.CREDENTIALS_FILE || resolve(APP_ROOT, '..', '..', 'credentials.yaml');
  const credentials = process.env.CREDENTIALS_FD?.trim()
    ? readCredentialsFd(process.env.CREDENTIALS_FD)
    : loadYamlFile(credentialsPath, true);
  // A missing key file is refused below with its own message; only an existing one has its mode checked here
  if (process.env.AMP_SIGNING_KEY_FILE && existsSync(process.env.AMP_SIGNING_KEY_FILE)) requirePrivateMode(process.env.AMP_SIGNING_KEY_FILE);

  // With CREDENTIALS_FD the descriptor is the one source of secrets: it wins over the environment (a stray .env must
  // not replace what the parent passed), a secret of the wrong type stops the start, and nothing is bootstrapped
  // (bootstrap would write a key into .env, a secret on disk)
  const fromFd = !!process.env.CREDENTIALS_FD?.trim();
  if (fromFd) {
    for (const [k, v] of [['admin_token', credentials?.admin_token], ['amp.api_key', credentials?.amp?.api_key]] as const) {
      if (v !== undefined && (typeof v !== 'string' || !v.trim())) throw new Error(`CREDENTIALS_FD: ${k} must be a non-empty string`);
    }
  }
  const fdString = (v: unknown) => (fromFd && typeof v === 'string' ? v : '');
  // The gateway's own AMP key: AMP_API_KEY, else `amp.api_key` in the credentials file (spec 3.9); else bootstrap
  let ampApiKey = fdString(credentials?.amp?.api_key) || process.env.AMP_API_KEY || (typeof credentials?.amp?.api_key === 'string' ? credentials.amp.api_key : '');
  let ampAgentAddress = process.env.AMP_AGENT_ADDRESS || '';
  let ampTenant = process.env.AMP_TENANT || '';
  let ampInboxDir = process.env.AMP_INBOX_DIR || '';

  // The front desk sets AMP_AUTO_BOOTSTRAP=false: a restart without an identity must not register a second one
  // A set AMP_SIGNING_KEY_FILE means the identity already exists: never register another one over it
  const autoBootstrap = parseFlag('AMP_AUTO_BOOTSTRAP', process.env.AMP_AUTO_BOOTSTRAP, true) && !fromFd;
  if (!ampApiKey && (!autoBootstrap || process.env.AMP_SIGNING_KEY_FILE)) {
    throw new Error(`No AMP identity (AMP_API_KEY or amp.api_key in the credentials file) and ${autoBootstrap ? 'AMP_SIGNING_KEY_FILE is set' : fromFd ? 'CREDENTIALS_FD is set' : 'AMP_AUTO_BOOTSTRAP=false'}: refusing to register a new one`);
  }
  // The key file signs as AMP_AGENT_ADDRESS: without it every route would be signed as nobody
  if (process.env.AMP_SIGNING_KEY_FILE && !ampAgentAddress) {
    throw new Error('AMP_SIGNING_KEY_FILE is set but AMP_AGENT_ADDRESS is not: set the address the key is registered under');
  }

  if (!ampApiKey) {
    const envFile = envCandidates.find(p => existsSync(p)) || resolve(APP_ROOT, '.env');
    const result = await bootstrapAMP({
      agentName: process.env.AMP_AGENT_NAME || 'email-bot',
      maestroUrl,
      tenant: process.env.AMP_TENANT,
      alias: 'Email Bridge',
      envFile,
      metadata: {
        agent_type: 'bridge',
        channel_type: 'email',
      },
    });
    ampApiKey = result.apiKey;
    ampAgentAddress = result.address;
    ampTenant = result.tenant;
    ampInboxDir = result.inboxDir;
  }

  // A key from the credentials file comes without the identity bootstrap writes to .env. Without AMP_TENANT every
  // agent address would be built as <name>@.aimaestro.local and every send-as check would fail: refuse to start.
  if ((fromFd || !process.env.AMP_API_KEY) && !ampTenant) {
    throw new Error('amp.api_key is in the credentials file but AMP_TENANT is not set: set the gateway\'s AMP identity (AMP_TENANT, AMP_AGENT_ADDRESS) in .env');
  }

  // Resolve inbox dir if not set
  if (!ampInboxDir && ampAgentAddress) {
    ampInboxDir = resolveInboxDir(ampAgentAddress);
  }

  // Load routing: one schema (mail-config.ts); a file-scope error refuses to start
  const routing = loadRouting();
  const imapMode = parseMailMode(process.env.MAIL_IMAP_MODE, 'MAIL_IMAP_MODE');
  const mailboxCredentials = parseMailboxCredentials(credentials?.mailboxes);
  // Validated whatever the mode (spec 3.9): a missing credential shows in /health before anyone turns IMAP on
  if (routing.imap) requireCredentials(routing.imap, mailboxCredentials);
  logImapConfigErrors(routing);

  // Mandrill stays required unless the company really runs on IMAP: the transport is on and at
  // least one mailbox starts. Otherwise the gateway would start with no inbound path at all.
  if (!credentials?.mandrill && !imapCarriesInbound(routing, imapMode)) {
    throw new Error(`Missing mandrill section in credentials file: ${credentialsPath} (it may be left out only when MAIL_IMAP_MODE is shadow or live and at least one IMAP mailbox is valid)`);
  }
  const mandrill = credentials?.mandrill ?? {};

  // Build webhook keys from credentials
  const webhookKeys: Record<string, string> = mandrill.webhook_keys || {};
  // A string or list here would make tenants '0', '1', ... with one-character keys: refused
  if (typeof webhookKeys !== 'object' || Array.isArray(webhookKeys) || Object.values(webhookKeys).some((v) => typeof v !== 'string' || !v)) {
    throw new Error('mandrill.webhook_keys must map each tenant to a non-empty key');
  }

  // No built-in agent name (spec 3.9): unset means none; routing.yaml defaults and the default group decide

  const config: GatewayConfig = {
    port: parseInt(process.env.PORT || '3020', 10),
    debug: process.env.DEBUG === 'true',
    amp: {
      apiKey: ampApiKey,
      agentAddress: ampAgentAddress,
      maestroUrl,
      defaultAgent: process.env.AMP_DEFAULT_AGENT || null,
      tenant: ampTenant,
      inboxDir: ampInboxDir,
      signingKeyFile: process.env.AMP_SIGNING_KEY_FILE || undefined,
      attachmentOrigins: parseAttachmentOrigins(process.env.AMP_ATTACHMENT_ORIGINS),
    },
    mandrill: {
      apiKey: mandrill.api_key || '',
      webhookKeys,
    },
    routing,
    imapMode,
    stateDir: process.env.STATE_DIR || './data',
    allowFirstRun: process.env.MAIL_ALLOW_FIRST_RUN === 'true',
    mailboxCredentials,
    outbound: {
      pollIntervalMs: parseInt(process.env.OUTBOUND_POLL_INTERVAL_MS || '30000', 10),
    },
    storage: {
      attachmentsPath: process.env.ATTACHMENTS_PATH || './attachments',
    },
    adminToken: fdString(credentials?.admin_token) || process.env.ADMIN_TOKEN || (typeof credentials?.admin_token === 'string' ? credentials.admin_token : ''),
    settingsReadOnly: parseReadOnly(process.env.SETTINGS_READ_ONLY),
    emailBaseDomain: process.env.EMAIL_BASE_DOMAIN || 'example.com',
    spamDropScore: parseSpamDropScore(process.env.EMAIL_SPAM_DROP_SCORE),
    ...platformSettings(credentials),
  };

  // Saved attachments are the sender's files: never under the folder the server serves (spec 3.12)
  if (servedBy(config.storage.attachmentsPath)) throw new Error(`ATTACHMENTS_PATH ${config.storage.attachmentsPath} is inside the served UI folder (ui/dist)`);

  // Validate essentials
  if (credentials?.mandrill && !config.mandrill.apiKey) {
    throw new Error('Missing mandrill.api_key in credentials');
  }
  if (!credentials?.mandrill) {
    console.warn('[CONFIG] No mandrill section: the Mandrill webhook and Mandrill sends are off');
  } else if (Object.keys(config.mandrill.webhookKeys).length === 0) {
    console.warn('[CONFIG] No webhook keys loaded - signature verification will fail');
  }
  if (process.env.EMAIL_SPAM_DROP_SCORE?.trim() && config.spamDropScore === null) {
    console.warn('[CONFIG] EMAIL_SPAM_DROP_SCORE is not a number - spam drop is off');
  }
  if (!config.amp.apiKey) {
    throw new Error('AMP_API_KEY not available after bootstrap');
  }
  // Live mail is never routed unsigned (spec 3.9): no key is a configuration error, not a warning
  // A key file named on purpose must work in every mode, so it fails at the both-modes-off check, not at go-live
  if (config.amp.signingKeyFile && !hasSigningKey(config.amp)) {
    throw new Error('AMP_SIGNING_KEY_FILE is not a readable Ed25519 private key');
  }
  if ((config.imapMode === 'live' || smtpMode() === 'live') && !hasSigningKey(config.amp)) {
    throw new Error(`No AMP signing key (${config.amp.signingKeyFile ? 'AMP_SIGNING_KEY_FILE' : 'the bootstrap key under AMP_INBOX_DIR'}) while MAIL_IMAP_MODE or MAIL_SMTP_MODE is live: live mail is never routed unsigned`);
  }

  return config;
}

/** A true/false setting; unset or empty is the default; anything else stops the start, never read as either */
export function parseFlag(name: string, raw: string | undefined, dflt: boolean): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '') return dflt;
  if (v === 'true' || v === 'false') return v === 'true';
  throw new Error(`${name} must be true or false, not "${raw}"`);
}

/** The heartbeat settings (spec 3.13). A bad one is logged by key name and keeps the gateway unhealthy; never the token. */
function platformSettings(credentials: any): { platform: GatewayConfig['platform']; platformError: string | null } {
  const { platform, error } = parsePlatform(process.env.PLATFORM_URL, process.env.COMPANY_ID, credentials?.platform?.gateway_token);
  if (error) console.error(`[CONFIG] Heartbeat refused: ${error}. The gateway reports unhealthy and sends no heartbeat`);
  return { platform, platformError: error };
}

/** The UI folder server.ts serves statically */
export const UI_DIST_PATH = resolve(APP_ROOT, 'ui', 'dist');

/** A path with its links resolved: the nearest folder that exists is resolved, the rest appended */
function realish(p: string): string {
  const abs = resolve(p);
  const rest: string[] = [];
  for (let cur = abs; ; cur = dirname(cur)) {
    try { return join(realpathSync(cur), ...rest.reverse()); } catch { /* not there yet */ }
    if (dirname(cur) === cur) return abs;
    rest.push(basename(cur));
  }
}

/** Is this path the served UI folder or inside it (links resolved; case ignored where the disk ignores it)? */
export function servedBy(p: string, served = UI_DIST_PATH): boolean {
  const fold = (x: string) => (process.platform === 'darwin' || process.platform === 'win32' ? x.toLowerCase() : x);
  const r = relative(fold(realish(served)), fold(realish(p)));
  return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r));
}

/** SETTINGS_READ_ONLY: "true" or "false" (or unset: false); anything else is a mistake, never read as "writable" */
export function parseReadOnly(raw: string | undefined): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'true') return true;
  if (v === '' || v === 'false') return false;
  throw new Error(`SETTINGS_READ_ONLY must be true or false, not "${raw}"`);
}

/**
 * The AMP key and every mail go to AI Maestro at this URL: https, or plain http only inside the trusted network
 * (loopback, private and Tailscale ranges, *.ts.net, *.local, a one-label LAN name). Plain http to anything else
 * would carry them over the internet in clear, so it stops the start. No credentials, query or fragment.
 */
export function checkMaestroUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('AMP_MAESTRO_URL is not a URL'); }
  if (u.username || u.password || u.search || u.hash) throw new Error('AMP_MAESTRO_URL must not carry credentials, a query or a fragment');
  if (u.protocol === 'https:') return raw;
  if (u.protocol !== 'http:') throw new Error('AMP_MAESTRO_URL must be https:// (or http:// inside the local network)');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)?.slice(1).map(Number);
  const inside = v4
    ? v4[0] === 127 || v4[0] === 10 || (v4[0] === 172 && v4[1] >= 16 && v4[1] <= 31) || (v4[0] === 192 && v4[1] === 168)
      || (v4[0] === 100 && v4[1] >= 64 && v4[1] <= 127) || (v4[0] === 169 && v4[1] === 254)
    : host === '::1' || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe80:/.test(host)
      || host === 'localhost' || host.endsWith('.ts.net') || host.endsWith('.local') || (!host.includes('.') && !host.includes(':'));
  if (!inside) throw new Error(`AMP_MAESTRO_URL is plain http to ${host}, outside the local network: use https://`);
  return raw;
}

export function getRoutingFilePath(): string {
  return process.env.ROUTING_FILE || resolve(APP_ROOT, 'routing.yaml');
}

/** IMAP is on and has at least one mailbox that will start. */
export function imapCarriesInbound(routing: RoutingConfig, mode: MailMode): boolean {
  return mode !== 'off' && !!routing.imap && !routing.imap.error && routing.imap.mailboxes.length > 0;
}

/** Read and validate routing.yaml. Throws on a file-scope error (see mail-config.ts). */
export function loadRouting(path = getRoutingFilePath()): RoutingConfig {
  try {
    return parseRouting(loadYamlFile(path));
  } catch (err) {
    if (err instanceof ConfigError) throw new ConfigError(`${path}: ${err.message}`);
    throw err;
  }
}

/**
 * Reload routing.yaml into the running config. An invalid file is refused and the routing in
 * use is kept (the error is thrown to the caller).
 */
export function reloadRouting(config: GatewayConfig): void {
  // A missing file at start means no routes; on a reload it would drop every route in use: refused instead
  const path = getRoutingFilePath();
  if (!existsSync(path)) throw new Error(`${path} not found: the routing in use is kept`);
  // An empty file (a writer that truncates before it writes) would drop every route: refused too. Write by rename.
  const data = loadYamlFile(path);
  if (data === null || data === undefined) throw new Error(`${path} is empty: the routing in use is kept`);
  let routing: RoutingConfig;
  try {
    routing = parseRouting(data);
  } catch (err) {
    if (err instanceof ConfigError) throw new ConfigError(`${path}: ${err.message}`);
    throw err;
  }
  if (routing.imap) requireCredentials(routing.imap, config.mailboxCredentials);
  config.routing = routing;
  logImapConfigErrors(config.routing);
  console.log(`[CONFIG] Routing reloaded: ${Object.keys(config.routing.routes).length} routes, ${Object.keys(config.routing.defaults).length} defaults`);
}

/** One clear line per mailbox that will not start, and for an imap section that is refused whole. */
export function logImapConfigErrors(routing: RoutingConfig): void {
  if (!routing.imap) return;
  if (routing.imap.error) console.error(`[CONFIG] IMAP refused: ${routing.imap.error}`);
  for (const [name, why] of Object.entries(routing.imap.mailboxErrors)) {
    console.error(`[CONFIG] Mailbox ${name} will not start: ${why}`);
  }
  for (const [alias, why] of Object.entries(routing.imap.sendAsErrors)) {
    console.error(`[CONFIG] Send-as ${alias} left out: ${why}`);
  }
  for (const mb of routing.imap.mailboxes) {
    if (mb.authservId) { noAuthservLogged.delete(mb.name); continue; }
    if (noAuthservLogged.has(mb.name)) continue;
    noAuthservLogged.add(mb.name);
    console.warn(`[CONFIG] Mailbox ${mb.name} has no authserv_id: every sender is outside; trusted senders, from_rules, urgent_rules and full_body_senders are off for it`);
  }
}

/** Mailboxes already logged as having no authserv_id: once per process, not at every reload */
const noAuthservLogged = new Set<string>();
