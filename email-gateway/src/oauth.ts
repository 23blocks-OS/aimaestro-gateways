/**
 * Sign in with Google and Microsoft (F170 G1): XOAUTH2 for IMAP and SMTP.
 *
 * A mailbox credential with `oauth: { provider, client_id, client_secret?, refresh_token, tenant? }` gets one
 * TokenSource for the whole process. It asks the provider's token endpoint for a short-lived access token, keeps it
 * until 5 minutes before it expires, and renews it when a server refuses it (the IMAP and SMTP clients ask once with
 * `force`). One refresh at a time per credential: callers that ask during a refresh share its answer, so a rotating
 * refresh token (Microsoft) is never sent twice.
 *
 * A new refresh token from the provider is kept in memory and written as one JSON line
 * {"credential":"<name>","refresh_token":"..."} to the descriptor TOKEN_UPDATES_FD (when set), so AI Maestro can
 * store it. `invalid_grant` marks the credential revoked: every later call fails at once, no request is made, and the
 * mailbox stops with the code `oauth-revoked` until a restart. No token, secret or response body is ever logged.
 */

import fs from 'fs';

export type OAuthProvider = 'google' | 'microsoft';

export interface OAuthSettings {
  provider: OAuthProvider;
  clientId: string;
  /** Left out for a Microsoft public client (PKCE) */
  clientSecret?: string;
  refreshToken: string;
  /** Microsoft only: a tenant id, a domain, common or organizations (default common) */
  tenant?: string;
}

export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const MICROSOFT_SCOPES = 'https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access';
const TENANT = /^[A-Za-z0-9][A-Za-z0-9.-]{0,99}$/;
/** Renew this long before the access token expires */
const EARLY_MS = 5 * 60_000;
const REFRESH_TIMEOUT_MS = 20_000;
const FORCE_COOLDOWN_MS = 30_000;

export const OAUTH_REVOKED = 'oauth-revoked';

export function tokenUrl(s: OAuthSettings): string {
  return s.provider === 'google' ? GOOGLE_TOKEN_URL : `https://login.microsoftonline.com/${s.tenant || 'common'}/oauth2/v2.0/token`;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '' && !/[\x00-\x1f\x7f]/.test(v);

/** The `oauth` map of a credentials entry, or null when it is not a valid one (the entry is then left out) */
export function parseOAuth(raw: unknown): OAuthSettings | null {
  if (!isObj(raw)) return null;
  const { provider, client_id, client_secret, refresh_token, tenant } = raw;
  if (provider !== 'google' && provider !== 'microsoft') return null;
  if (!text(client_id) || !text(refresh_token)) return null;
  if (client_secret !== undefined && client_secret !== null && !text(client_secret)) return null;
  // The tenant becomes part of the token URL: a plain name only, never a path or a host
  if (tenant !== undefined && tenant !== null && (provider !== 'microsoft' || !text(tenant) || !TENANT.test(tenant))) return null;
  return {
    provider, clientId: client_id, refreshToken: refresh_token,
    ...(text(client_secret) ? { clientSecret: client_secret } : {}),
    ...(text(tenant) ? { tenant } : {}),
  };
}

export class OAuthError extends Error {
  /** oauth-network, oauth-error or oauth-revoked; kept apart from `code`, which nodemailer overwrites with EAUTH */
  readonly kind: string;
  constructor(message: string, readonly code: string) {
    super(message);
    this.kind = code;
  }
}

/** The provider answered invalid_grant: the person must sign in again */
export class OAuthRevoked extends OAuthError {
  constructor(credential: string) {
    super(`${OAUTH_REVOKED}: the sign-in of credential ${credential} was revoked or expired; sign in again`, OAUTH_REVOKED);
  }
}

/**
 * TOKEN_UPDATES_FD, checked once when this module loads (before the gateway opens a file or socket of its own) and
 * taken out of the environment so no child inherits it. Accepted only when it is open and a pipe, a socket or a
 * file: a number that was not really inherited could later name one of the gateway's own sockets or files.
 */
export function updatesFd(fdText: string | undefined, log = (l: string) => console.error(l)): number | null {
  const v = fdText?.trim();
  if (!v) return null;
  // 0, 1 and 2 are stdin, stdout and stderr: the token would land in a log
  if (!/^\d+$/.test(v) || Number(v) < 3) {
    log('[OAUTH] TOKEN_UPDATES_FD must be a descriptor number of 3 or more; rotated refresh tokens are kept in memory only');
    return null;
  }
  try {
    const st = fs.fstatSync(Number(v));
    if (st.isFIFO() || st.isSocket() || st.isFile()) return Number(v);
  } catch { /* not open */ }
  log(`[OAUTH] TOKEN_UPDATES_FD ${v} is not an open pipe, socket or file; rotated refresh tokens are kept in memory only`);
  return null;
}
const UPDATES_FD = updatesFd(process.env.TOKEN_UPDATES_FD);
delete process.env.TOKEN_UPDATES_FD;

/** Writes the rotated refresh token for AI Maestro (TOKEN_UPDATES_FD); the token stays in memory either way */
export function writeTokenUpdate(credential: string, refreshToken: string, fd: number | null = UPDATES_FD, log = (l: string) => console.error(l)): void {
  if (fd === null) return;
  const line = Buffer.from(JSON.stringify({ credential, refresh_token: refreshToken }) + '\n');
  try {
    for (let off = 0; off < line.length;) off += fs.writeSync(fd, line, off);
  } catch (err) {
    log(`[OAUTH] ${credential}: the new refresh token could not be written to TOKEN_UPDATES_FD (${(err as NodeJS.ErrnoException)?.code ?? 'error'}); kept in memory only`);
  }
}

/** What to take out of an error line: the password, or the OAuth secrets */
export const credentialSecrets = (cred: { pass?: string; password?: string; token?: TokenSource }): string[] =>
  [cred.pass ?? cred.password ?? '', ...(cred.token?.secrets() ?? [])].filter(Boolean);

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
let fetchImpl: FetchLike = (url, init) => fetch(url, init);

/** Tests only: a fake token endpoint (the URL is still the provider's; the fake decides what to answer) */
export function setOAuthFetchForTests(f: FetchLike | null): void {
  fetchImpl = f ?? ((url, init) => fetch(url, init));
}

export class TokenSource {
  private access: { token: string; expiresAt: number } | null = null;
  private inflight: Promise<string> | null = null;
  private revokedFlag = false;
  /** When a forced refresh last ended: a server that refuses every token (SMTP AUTH off) must not cost a refresh per send */
  private forcedAt = -Infinity;

  constructor(
    readonly credential: string,
    private s: OAuthSettings,
    private opts: { now?: () => number; onRotate?: (credential: string, refreshToken: string) => void } = {},
  ) {}

  get provider(): OAuthProvider {
    return this.s.provider;
  }

  get revoked(): boolean {
    return this.revokedFlag;
  }

  /** Everything to take out of an error line before it is logged */
  secrets(): string[] {
    return [this.s.refreshToken, this.s.clientSecret, this.access?.token].filter((x): x is string => !!x);
  }

  /** A valid access token; `force` renews it (the server refused the one we had) */
  async accessToken(force = false): Promise<string> {
    if (this.revokedFlag) throw new OAuthRevoked(this.credential);
    const now = (this.opts.now ?? Date.now)();
    if (force && this.access && now - this.forcedAt < FORCE_COOLDOWN_MS) force = false;
    if (!force && this.access && now < this.access.expiresAt) return this.access.token;
    if (force) this.forcedAt = now;
    // One refresh at a time: a rotated refresh token must not be sent twice
    this.inflight ??= this.refresh().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private async refresh(): Promise<string> {
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: this.s.refreshToken, client_id: this.s.clientId });
    if (this.s.clientSecret) body.set('client_secret', this.s.clientSecret);
    if (this.s.provider === 'microsoft') body.set('scope', MICROSOFT_SCOPES);
    let res: Response;
    try {
      res = await fetchImpl(tokenUrl(this.s), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      });
    } catch (err) {
      // fetch's message never holds the request body; the code only, to be sure
      throw new OAuthError(`token refresh for ${this.credential} failed: ${(err as { name?: string })?.name === 'TimeoutError' ? 'timeout' : 'network-error'}`, 'oauth-network');
    }
    let data: Record<string, unknown> = {};
    try { const j = await res.json(); if (isObj(j)) data = j; } catch { /* not JSON */ }
    if (!res.ok || !text(data.access_token)) {
      // The error code only: a description or a body could echo what was sent
      const code = typeof data.error === 'string' && /^[a-z_]{1,40}$/.test(data.error) ? data.error : `http-${res.status}`;
      if (code === 'invalid_grant') {
        this.revokedFlag = true;
        this.access = null;
        throw new OAuthRevoked(this.credential);
      }
      throw new OAuthError(`token refresh for ${this.credential} failed: ${code}`, 'oauth-error');
    }
    const lifetimeMs = (Number.isFinite(Number(data.expires_in)) && Number(data.expires_in) > 0 ? Number(data.expires_in) : 3600) * 1000;
    // Renew 5 minutes early, or at half the lifetime when it is short
    this.access = { token: data.access_token, expiresAt: (this.opts.now ?? Date.now)() + lifetimeMs - Math.min(EARLY_MS, lifetimeMs / 2) };
    if (text(data.refresh_token) && data.refresh_token !== this.s.refreshToken) {
      this.s.refreshToken = data.refresh_token;
      (this.opts.onRotate ?? writeTokenUpdate)(this.credential, data.refresh_token);
    }
    return data.access_token;
  }
}
