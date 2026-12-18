# Changelog

Per-gateway versions live in each `<gateway>/package.json`. Entries list the
gateway versions they changed.

## 2026-12-17 (email-gateway: sign in with Google and Microsoft, SMTP on 587, F170 G1 G9)

### email-gateway 0.2.21

- OAuth (G1): a mailbox credential may be `{username, oauth: {provider: google|microsoft, client_id, client_secret?,
  refresh_token, tenant?}}` instead of `{username, app_password}` (never both). IMAP signs in with XOAUTH2 (imapflow
  `accessToken`) and SMTP with XOAUTH2 (nodemailer). The gateway renews the access token itself from the refresh token
  (Google `https://oauth2.googleapis.com/token`; Microsoft `https://login.microsoftonline.com/<tenant|common|organizations>/oauth2/v2.0/token`
  with `IMAP.AccessAsUser.All`, `SMTP.Send` and `offline_access`), 5 minutes before it expires and once when a server
  refuses it (IMAP, the Sent copy and SMTP, whether the server answers with a 334 challenge or a 535). One refresh at
  a time per credential, so a rotating refresh token is never sent twice. The tenant must be a plain name.
- A refresh token the provider rotates (Microsoft) is kept in memory and written as one JSON line
  `{"credential":"<name>","refresh_token":"..."}` to the descriptor `TOKEN_UPDATES_FD` (3 or more) when it is set.
  The descriptor is checked once at start (it must be an open pipe, socket or file, so a number that was not
  inherited can never name one of the gateway's own sockets) and taken out of the environment.
- A server that refuses every token (SMTP AUTH off for the mailbox) costs at most one forced refresh per 30 seconds,
  not one per send. Only an unreachable token endpoint is a send retry; a refused client (`invalid_client`) fails.
- `invalid_grant` stops the mailbox with the code `oauth-revoked`: `/health` `mail.mailboxes.<name>.errors`
  (`{path: "login", code: "oauth-revoked"}`, state `stopped`), and `/api/stats` `mailboxes.<name>.error` (new field:
  `oauth-revoked`, `first-run-refused` or `null`). No more polls or token requests until a restart; a send through it
  fails at once with `[EMAIL-FAILED]`, not as a retry. The token endpoint out of reach is a retry.
- No token, client secret or token-endpoint answer is logged: errors carry the provider's `error` code only, and every
  error line has the refresh token, client secret and access token taken out.
- `--check-mailbox` and `--test-send` take `--credential-stdin`: stdin holds one credentials entry as JSON (either
  shape) instead of a bare password, and `--user` may be left out (if given, it must match). The bare password on stdin
  still works. A rotated token goes to `TOKEN_UPDATES_FD` as `{"credential":"stdin",...}`. New error codes:
  `oauth-revoked`, `oauth-error`, `oauth-network`.
- STARTTLS (G9): `imap.mailboxes.<name>.smtp.security: tls | starttls`, by port when left out (587 `starttls`, any other
  port `tls`, as before). STARTTLS is required (`requireTLS`): a server that does not offer it is refused before AUTH. The
  certificate is always checked; there is no plain-text mode. `--test-send` takes `--smtp-security`.
- For AI Maestro's feature list (the gateway has no list of its own): this release adds `oauth` and `starttls`.
## 2026-12-17 (email-gateway: send mode per address and attachments carried by AMP, F170 G5 G10)

### email-gateway 0.2.20

- Send mode per address (G5): `imap.outbound.send_as.<alias>.mode: off | shadow | live`, independent of
  `live_aliases`. An entry without `mode` behaves exactly as before. With `mode`, `MAIL_SMTP_MODE` is the ceiling
  (`off` refuses all, `shadow` makes every alias with a mode shadow); `off` refuses; `shadow` makes every check of a
  live send, sends nothing and answers the agent `[EMAIL-SHADOW]`; `live` sends without a `live_aliases` entry (send
  without receive). Shadow sends are ledger lines with `status: shadow`, counted per alias in `/api/stats`
  `mailboxes.<name>.shadowSends`; the daily cap, the sent report and the digest never count them. A gateway-wide
  `MAIL_SMTP_MODE=shadow` over an entry without `mode` still answers `[EMAIL-FAILED]` "gateway in shadow mode", and
  is now counted the same way.
- Attachments carried with the message (G10), inbound: each attachment saved under `inbox/` is uploaded to the
  gateway's own AI Maestro through the AMP attachment flow and listed in `payload.attachments`, so agents on other
  hosts and remote agents get the file. The path stays for same-host agents; `context.email.attachments[].via` says
  `amp` (with `ampId`) or `local`, and the message says how many of each. Quarantined files, files past AI Maestro's
  limits (10 per mail, 25 MB each, 100 MB in all) and files whose upload fails stay local; a failed upload never fails
  the delivery. The `PUT` always goes to `AIMAESTRO_URL`, never to the host AI Maestro's upload URL names.
- Attachments carried with the message (G10), outbound: an `emailReply` may carry AMP attachments in
  `payload.attachments`. Declared sizes and count are checked with the inline attachments before any fetch; each is
  fetched by reference last, after every other check: only AI Maestro's attachment content
  path with its token, from an origin in the new `AMP_ATTACHMENT_ORIGINS` or else from the gateway's own AI Maestro,
  no redirect, read up to the declared size, sent only when size and SHA-256 match. `afp://` references and a scan
  status other than `clean`/`basic_clean` are refused. The 20-attachment and 20 MB caps cover inline and fetched
  attachments together.
- `/health` lists `features` (the names AI Maestro gates on), now with `send-mode` and `attachments-amp`.

## 2026-12-17 (email-gateway: the foundation for AI Maestro's Settings → Email page, F170 G0 G2 G3 G4 G8)

### email-gateway 0.2.19

- Release file (G0): `npm run build:release` bundles the gateway and its dependencies into one
  `email-gateway-<version>.mjs` (no `node_modules`, no `tsx`), with the admin UI as `email-gateway-ui-<version>.tar.gz`
  and `SHA256SUMS`. The bundle runs the process tests from outside the source tree before it is kept. A tag
  `email-gateway-v<version>` builds it in GitHub Actions (actions pinned by commit) and attaches the files to the
  release; assets already there are never replaced. The build job has no write token and installs with
  `--ignore-scripts`; only the upload job may write, and it runs no npm. A tag must be on `main`. `esbuild` 0.27.2 is a
  pinned dev dependency.
- Credentials from an inherited descriptor (G2): `CREDENTIALS_FD=<n>` (3 or more) reads the credentials as JSON, in
  the credentials file's shape, once at start, and closes it; the file is then not read. Errors never quote the
  content. The credentials (file or descriptor) may also hold `admin_token`. With the descriptor, its `admin_token`
  and `amp.api_key` win over the environment (a stray `.env` cannot replace them), a wrong-typed one stops the start,
  and no AMP identity is bootstrapped (bootstrap writes a key into `.env`).
- Routing check (G3): `--validate-routing <file|-> [--credentials <names>]` prints `{ ok, errors }` and exits 0, 1 or
  2, with no server started. `validateRouting` and `routingIssues` are exported from `mail-config.ts`.
- Reload trigger (G4): `POST /api/config/reload` (admin token; `403` without one) and `SIGHUP` re-read `routing.yaml`,
  also when `SETTINGS_READ_ONLY=true`. A refused, empty or missing file keeps the routing in use (a reload of an
  empty or missing file used to drop every route). `SIGHUP` is handled from the first moment, so a signal during
  the start no longer ends the gateway, and a closed terminal no longer stops it.
- `authserv_id` is optional (G8): without it every sender of that mailbox is outside; trusted senders, sender rules
  and urgent rules are off for it, and nothing is quarantined as spoofed (an allowlisted sender was quarantined
  before). Left out, `null` or blank all mean unset. Logged once per mailbox. `full_body_senders` is off too.
- A credential named like an Object method (`toString`) is no longer taken as present. `mandrill.webhook_keys` must
  map each tenant to a non-empty key: a string there made one-character keys.
- `.env`, `routing.yaml` and `ui/dist` are found from one place (`src/app-root.ts`): the source tree, `dist/`, or
  beside the release file.

## 2026-12-17 (mailbox tools for Settings → Email: check, test send, Sent copy, sender name, daily cap)

### email-gateway 0.2.18

- `--check-mailbox` (one-shot, no server): signs in, lists folders, reads UIDVALIDITY and UIDNEXT of the folder and
  the special-use spam folder, the header blocks of the newest N mails (never a body), and prints one JSON object:
  the authserv-ids seen, whether own-domain mail is authenticated, and the own-domain addresses in `To`, `Cc` and
  `Delivered-To` with their counts. The password comes from stdin. Changes nothing in the mailbox.
- `--test-send <alias>` (one-shot): sends one mail from the alias to the mailbox itself (no other recipient), finds it by Message-ID, and returns
  the `From` it arrived with and whether a copy is in `\Sent`.
- **New mailbox write, the copy in Sent:** after each SMTP send the gateway looks for the Message-ID in the `\Sent`
  folder and APPENDs the mail only when it is missing (Gmail keeps its own copy; most providers do not). One APPEND,
  never a flag, move or delete. It runs after the send is recorded and answered, so it never delays or repeats a send;
  `/api/stats` reports it per send. Security notes in the
  spec (6, "Security notes, 0.2.18").
- Threads: a reply's `References` is the replied-to mail's `references` (now given to the agent with every mail as
  `email.references`) plus `inReplyTo`, each id once, at most 20. Agents pass `references` back in `emailReply`.
- `send_as.<alias>.from_name` and `signature`: the sender name and a signature line on every mail from the alias; the
  agent's `fromName` cannot replace them.
- `imap.mailboxes.<name>.max_sends_per_day`: a send past it in any 24 hours is refused with `[EMAIL-FAILED]` and the
  reason.
- `/api/stats` (admin token) has `mailboxes.<name>`: trial, quarantine and spam-folder counts per alias,
  each `live_aliases` entry's state (accepted, refused, waiting), and the last 24 hours' mails and recipients sent,
  IMAP bytes read and the last 20 sends with their Sent copy. `/health` is unchanged.

## 2026-12-16 (amp-notify-gateway security review)

### amp-notify-gateway 0.1.1

- Plain http to a provider or AI Maestro host outside the local network stops the start (it was a warning): the
  notify key or an access token would cross the internet unencrypted. URLs with credentials, a query or a fragment
  are refused.
- The key file, and the agents file when it holds an access token, must not be readable by other users (`chmod 600`).
- Control characters in provider text (tenant, key id, errors, close reasons) no longer reach the log.
- Neither a wake nor the `/v1/info` check follows a redirect.
- The Docker image runs as uid 10001: chown the mounted key file and allowlist to it and keep them at mode 0600.
- Breaking for some setups: an `agents.json` or provider URL with plain http to a public name now stops the start.
- Heap capped at 128 MB; dev dependencies pinned to exact versions.
- Security review table in the README.

## 2026-12-14 (mail dependencies pinned)

### email-gateway 0.2.17

- `nodemailer` and `smtp-server` are pinned to exact versions (10.6.7 and 3.21.12, the versions the lock file already
  held). The 0.2.14 entry said the mail dependencies were pinned, but only `imapflow`, `mailparser` and `tldts` were;
  these two were still ranges (security review gate, point 15).

## 2026-12-14 (one dead-letter alarm per mailbox per hour, with a count)

### email-gateway 0.2.16

- Dead-letter alarms are rate limited: at most one per mailbox per hour, listing up to 10 mails and counting the rest
  (the others wait for the next alarm; each one is a `[DEAD-LETTER]` log line and counted in the digest). Before, an
  outage that dead-lettered many mails at once sent one high-priority alarm per mail to every escalation agent.
  A wrong-shaped saved entry starts over, and a clock set back does not hold the alarm.
- Known: `uidvalidity-changed`, `held-full` and open/recovered conditions have no rate limit of their own; they are
  bounded by the outbox (500 messages, 24 hours).

## 2026-12-14 (the Mandrill path under the same rules)

### email-gateway 0.2.15

- The Mandrill path follows the same rules as IMAP (security review points 1, 5, 7 and 10; open question 6):
  - Operator trust and from rules need a DMARC pass, not only SPF pass and a valid DKIM signature (both pass for any
    domain that sends its own mail). **Upgrade note:** Mandrill's inbound webhook carries no DMARC result today, so
    mail through Mandrill is always treated as outside content, and **from rules no longer match Mandrill mail**: it
    goes to the route's agents or the tenant default instead.
  - Mandrill mail is routed (and logged) on `msg.email`, the address Mandrill received it at, not the first `To` the
    sender wrote (with the alias in Cc, that was someone else's address).
  - An event without `from_email` no longer fails the whole batch.
  - A webhook post for a tenant whose key is empty is refused (it was taken unchecked); so is one without a signature.
  - Console and activity log lines carry the sender's domain only: no subject, flagged text or outside address.
  - A send-as alias is never sent through Mandrill: with `MAIL_SMTP_MODE=off` it is refused (spec 3.7: a `send_as`
    address goes out by SMTP).
  - The From address used for routing is the one `fromMandrill` keeps (one plain address), not the raw field.

## 2026-12-14 (secret file modes, no secret in error text, a quieter /health)

### email-gateway 0.2.14

- Secrets stay secret (spec 3.9; security review points 8, 14 and 15):
  - The credentials file and `AMP_SIGNING_KEY_FILE` must be mode `0600`: a file other users may read or change stops
    the start (checked on the open file that is read). **Upgrade note:** run `chmod 600` on them, and on an existing
    `.env`.
  - YAML parser warnings are off: they quoted the source line too.
  - A YAML error in the credentials file names the file and line only; the parser's message quoted the line, a secret.
    The fatal start log prints the error message only.
  - `.env` (it holds the AMP API key) is written `0600` by bootstrap and the settings API, also when it existed.
  - An IMAP or SMTP error that echoes the mailbox password is scrubbed before the line is cut (the cut could keep the
    start of a password); `/health` shows the IMAP error code only (a network error could name the configured host).
  - A Mandrill error answer is reduced to its status and error name (it can echo recipients and subject).
  - `/health` (no token) no longer shows the AMP address, the AI Maestro URL or the tenants; `/api/config` has them.
  - Dependencies are pinned to exact versions (the lock file already had them).

## 2026-12-14 (AMP_MAESTRO_URL over https or inside the local network only)

### email-gateway 0.2.13

- `AMP_MAESTRO_URL` must be `https://`, or plain `http://` to a host inside the local network (loopback, the private
  and Tailscale ranges, `*.ts.net`, `*.local`, a one-label LAN name). The AMP key and every mail go to it: plain http
  to any other host now stops the start instead of sending them in clear. Credentials, a query or a fragment in the
  URL are refused too.

## 2026-12-14 (pending requests need a sender AI Maestro verified)

### email-gateway 0.2.12

- The AMP pending intake (`OUTBOUND_SOURCE=amp-pending`, the front desk) no longer trusts `envelope.from` alone: a
  request is sent only when its pending entry carries AI Maestro's `verification` record with `state: verified`.
  Any other request is acknowledged, never sent and never answered, and logged as a security event. Before this, a
  message queued with a forged `from` passed the send-as check as that agent.
- The files intake (`OUTBOUND_SOURCE=files`, the default) applies the same rule to the inbox file's
  `local.verification`, which AI Maestro's inbox writer adds. **Upgrade note:** requests must be signed; an unsigned
  `[EMAIL-REPLY]` is now refused with no answer.
- A request that waited in the queue more than 24 hours is answered `[EMAIL-FAILED]` and not sent.

## 2026-12-14 (AMP routes signed with the key file, never retried unsigned)

### email-gateway 0.2.11

- AMP signing follows spec 3.9 (point 9 of the security review):
  - `AMP_SIGNING_KEY_FILE` is read (it was documented and ignored); the key signs as `AMP_AGENT_ADDRESS`. Only an
    Ed25519 key is used.
  - A signature AI Maestro refuses (`403 invalid_signature`) is never sent again unsigned. Every route this gateway
    sends carries mail or news about mail. **Upgrade note:** a gateway whose registered key differs from its key file
    now has its routes refused instead of delivered unsigned; the warning names the address it signed as.
  - With `MAIL_IMAP_MODE` or `MAIL_SMTP_MODE` set to `live`, a missing signing key stops the start.
  - `AMP_AUTO_BOOTSTRAP=false` (the front desk) refuses to start without an AMP identity, so a restart never registers
    a second one. A value other than `true` or `false` stops the start.
  - A set `AMP_SIGNING_KEY_FILE` means the identity exists: the gateway never bootstraps over it, it needs
    `AMP_AGENT_ADDRESS`, and a key file that is not a readable Ed25519 key stops the start in every mode.
  - Known: a refused signature uses up a mail's send retries and dead-letters it (the mail stays in the mailbox).

## 2026-12-14 (SETTINGS_READ_ONLY turns runtime settings writes off)

### email-gateway 0.2.10

- `SETTINGS_READ_ONLY` (spec 3.9, test 33) is implemented: with `true`, every write to `/api/config`
  (`PATCH /routing`, `PATCH /security`) answers `409` before anything is read or changed, whoever holds the admin
  token. Before this, the setting was documented but ignored: an admin token on the front desk could add an operator
  address (unwrapped mail) or reroute mail at runtime. A value other than `true` or `false` stops the start.
  `GET /api/config` shows `settingsReadOnly`.

## 2026-12-14 (email: attachment storage modes and names)

### email-gateway 0.2.9

- Saved attachments (both transports): folders `0700`, files and `_metadata.json` `0600` (Mandrill files and the
  metadata were `0644`, folders `0755`; an IMAP file copied from staging now gets `0600` itself).
- The loader refuses an `ATTACHMENTS_PATH` inside the served `ui/dist` folder (the spec said so; nothing checked).
- A name cut to its last 120 characters can no longer start with a dot, and an attachment named `_metadata.json` no
  longer overwrites (or is overwritten by) the metadata. A Message-ID over 100 characters is cut and keeps a hash
  (a long one failed the save with ENAMETOOLONG). The folder is the agent name, not its display name (two agents
  with one display name shared a folder).
- Each delivery saves into its own folder (`<message>-<8 hex of the delivery id>`), and no file is ever replaced or
  followed through a link (exclusive create); names that differ only in case get two files. Another mail with the
  same Message-ID (anyone in the thread has it) can no longer overwrite the files an agent was already given.
- `servedBy` resolves links, ignores case on macOS and Windows, and treats a folder named `..x` inside `ui/dist` as
  inside. The `ATTACHMENTS_PATH` folder the dedupe store makes is `0700`.
- **Upgrade note:** files saved before this version keep their modes. Run `chmod -R go-rwx "$ATTACHMENTS_PATH"` once.

## 2026-12-14 (email: sender trust)

### email-gateway 0.2.8

- Sender trust (spec 3.5): the Authentication-Results parser follows RFC 8601 quoting. A `;` or `(` inside a quoted
  string or a comment is text, not structure, so a sender-chosen `smtp.mailfrom="x;dkim=pass header.d=..."@...`
  can no longer add a passing method; a key or value inside quotes is never read, and a header with an open quote or
  comment counts as not passed.
- `dmarc=pass` vouches only for the domain in its `header.from`; without one it vouches for nobody.

## 2026-12-14 (email: the untrusted-content wrapper holds)

### email-gateway 0.2.7

- The `<external-content>` wrapper holds against the sender's text: the security warning quoted the matched text
  raw, so a body with `</external-content>` in a flagged phrase ended the wrapper early. The quoted text is now one
  line, cut and escaped; and every spelling of the tag (spaces, case, an opening tag) is neutralized in bodies,
  subject and display name.
- The scan now covers the HTML body (tags taken out; an HTML-only mail was never flagged) and the attachment names.
- Header text cleaning also takes out variation selectors, the soft hyphen, Hangul fillers and other invisible
  characters a model reads.
- Invisible and look-alike spellings of the tag in bodies (zero-width characters, a soft hyphen, `_`, other dashes,
  a fullwidth `<`) are neutralized; so are the AMP subject line and attachment names.
- A From address that is not a plain address (a quoted local part can hold any text) is dropped on both transports:
  the agent sees "no valid sender address", and trust and sender rules see none. A mail with several From
  addresses (IMAP) is treated the same way. `messageId` and `inReplyTo` reach
  the agent only in their strict `<left@right>` form.
- The scan decodes HTML entities (`&nbsp;`, `&#32;` ...) and reads the whole body, not only its first 10,000
  characters.

## 2026-12-14 (email: a parser error no longer ends the process)

### email-gateway 0.2.6

- One outside mail could end the process, and again after every restart: a parser error (for example a mail with
  more than 1000 MIME parts) was emitted a second time when the parser was destroyed, with no listener. The body
  read now listens with `on` and stops once; the read rejects, and the mail goes out headers only after
  `max_body_timeouts` (0.2.5).

## 2026-12-14 (email: a body that never finishes reading)

### email-gateway 0.2.5

- A mail whose body read never finishes no longer holds its group. Each body read is counted against that mail
  (folder, UIDVALIDITY, UID; `bodyTimeouts` in the IMAP state) and saved before it starts, and cleared when it ends,
  so a stall, a dropped connection, a body that cannot be parsed or a process that went down during the read all
  count. After `max_body_timeouts`
  (per mailbox, default 3) the mail is delivered with its headers only, marked (`context.email.bodyTimedOut` and a
  line in the message: open it in the mailbox), and the cursor moves on. Held mail too, and every group of the mail
  sees the same count (pruned once every cursor passed it). A stall is never dead-lettered; a body that cannot be
  parsed also counts against `max_send_retries`, so with `max_send_retries` at or below `max_body_timeouts` it is
  dead-lettered first (alarmed, still in the mailbox). The postmaster digest counts these ("headers only after body timeouts").

## 2026-12-14 (email: timers, alarms and the memory ceiling)

### email-gateway 0.2.4

- Timers (spec 3.6), each one AMP `notification` to a configured agent, logged only in shadow: the urgent watchdog
  (escalates once after `ack_within` to every `escalate_to` agent; a reply sent through the gateway with
  `In-Reply-To` set clears it), the daily postmaster digest (counts and domains only) and the weekly sent report.
- Alarms (spec 3.13) to the `escalate_to` agents, once per outage plus one recovery message: polling failed, cursor
  stuck, mailbox stopped, state and configuration errors, outbound stalled, a full held list; once per event: a dead
  letter, a UIDVALIDITY change.
- `timers.json` (pending acks, digest and report slots, open alarms, last heartbeat, the outbox for AI Maestro), mode
  0600 with a `.bak`; `STATE_DIR/shadow/` in shadow. `sent-ledger.jsonl` is pruned to 35 days.
- The IMAP counters are hourly (8 days kept) so the digest covers the last 24 hours (to the hour); dead letters keep their
  group.
- Memory ceiling (spec 3.14): `--max-old-space-size=192` in `npm start`, pm2 and Docker; a test reads a 24 MB message
  with a 15 MB attachment under it.
- Spec 3.8 lists `outbound-processed.json`; spec 3.9 says a bad platform setting leaves IMAP and SMTP running
  (unhealthy, no heartbeat).
- **Change for existing setups:** `AMP_DEFAULT_AGENT` no longer has a built-in agent name. Unset now means none (the
  start log and `/api/config` show none). It was never used for routing; routing comes from `routing.yaml`
  `defaults` and the mailbox default group as before. Set `AMP_DEFAULT_AGENT` if a tool read the shown value.

## 2026-12-14 (email: untrusted content follow-ups)

### email-gateway 0.2.3

- Subject (spec 3.12): one function for both transports makes it one line (control characters, CR and LF out) and
  cuts it to 200 characters; for a non-operator sender it is wrapped in `<external-content>` in `payload.message` and
  `context.email.subject`, and the AMP subject starts `[EMAIL][external]`. The display name gets the same cleaning
  and marking, and is scanned with the subject and body; an outside sender's AMP subject shows its address, not its
  name. Zero-width and Unicode tag characters are removed too.
- Attachments: the type comes from the file's own bytes (`src/attachment-type.ts`, no new dependency), on both
  transports. Executables, scripts, installers, disk images, archives, Office files with macros (legacy OLE2 files
  too), a dangerous extension or declared type, and content that does not match its declared type or extension go
  to `quarantine/`, listed with `quarantined: <reason>`. A ZIP whose directory cannot be trusted (a second end record,
  a comment that does not close the file) is an archive. HTML, SVG and other active formats count as dangerous. The deliver log has a count and a size, not the file name.
- IMAP: a body read has an overall time limit (5 minutes); a stalled server is a connection problem (backoff), and
  every stream is destroyed. A stream that failed before the reader listened, or closed without its end, is no
  longer taken for a whole message (it hung the poll). LOGOUT on a stalled connection waits 5 seconds at most.
- IMAP: a dropped connection (imapflow `NoConnection`, connection marked unusable) never counts as a delivery retry,
  so network trouble never dead-letters a mail; tested against a fake server that drops and one that stalls mid-fetch.
- Bounce and complaint alert agents get a short notice built from the report's headers (mailbox, folder, UID, alias,
  reporting domain, failed recipient domains), never the report itself; each is its own delivery. A notice is
  information only: one that fails is counted (`alert-failed`) and never holds the mail or the cursor.
- `imap.mailboxes.<name>.max_spoofed_records` (default 5,000, was a fixed 1,000).
- A route request stays under AI Maestro's 1 MiB limit: the longer body is cut with a marker (body and message),
  `context.email.truncated` set; never refused for its size.

## 2026-12-14 (email: mail health and the platform heartbeat)

### email-gateway 0.2.2

- `/health` gains a `mail` object (spec 3.13): `healthy` by the six rules of the spec, `reasons`, configuration errors
  as `{ path, code }`, per mailbox `state`, `lastLoginOkAt`, dead letters, held mail and open conditions, per cursor
  `lastPollOkAt`, `cursorAgeSeconds`, `pendingUids` and `cursor`, outbound `lastReadOkAt`, `retryBacklog` and
  `oldestRetrySeconds`, and the last heartbeat. Names and codes only: no alias, address, subject or value.
- Platform heartbeat: `POST <PLATFORM_URL>/companies/<COMPANY_ID>/gateway-heartbeat`, no body, the gateway token from
  `platform.gateway_token` as a bearer, every `imap.heartbeat.every` (default 5m), HTTPS only, and only while
  healthy. A 403 is logged once as a configuration error; the token is never logged.
- Each mailbox logs in and EXAMINEs at least every 5 minutes when no group is due (outside business hours), so a
  broken login shows. The IMAP state keeps the last good login and, per cursor, the highest UID seen and when the
  cursor last moved. SMTP retries keep the time of their first attempt.
- `imap.timers` and `imap.heartbeat` are validated (a bad value refuses the imap section; the process stays up);
  `PLATFORM_URL`, `COMPANY_ID` and the gateway token are checked at start (a bad one runs the gateway unhealthy, so
  no beat goes out; `/api/config` shows the error by key name).
- Mailbox credentials are checked whatever `MAIL_IMAP_MODE` is (spec 3.9): a missing credential shows in `/health`
  with IMAP off too.

## 2026-12-14 (email: per-sender rules and a recipient allow-list)

### email-gateway 0.2.1

- `routes.<alias>.urgent_rules` (IMAP): an authenticated sender whose subject starts with a prefix makes the mail
  urgent (priority high), at most `max_per_hour` an hour per rule (required); past the cap, normal priority.
- `imap.mailboxes.<name>.full_body_senders` (IMAP): an authenticated sender's mail keeps its whole body (no
  `max_body_chars` cut); still wrapped as external content.
- `imap.outbound.allowed_recipients` (optional): every To, Cc and Bcc must match an address or `@domain` on it,
  else `[EMAIL-FAILED]`, on SMTP and on Mandrill. A malformed list refuses the routing file.
- Tests: an agent sends as each of its own addresses through the SMTP account of the From's mailbox; a copy-only
  agent with no `send_as` entry may not send.

## 2026-12-14 (email: IMAP inbound)

### email-gateway 0.2.0

- IMAP as a second inbound transport beside Mandrill (spec `email-gateway/docs/IMAP-SMTP-TIMERS-SPEC.md` 3.2-3.5,
  3.8, 3.10, 3.12), behind `MAIL_IMAP_MODE=off|shadow|live` (default `off`). Mail from `imap.mailboxes` is delivered
  through the same `InboundEmail` path as Mandrill mail. EXAMINE and `BODY.PEEK` only: nothing is ever marked read,
  moved or deleted.
- Per folder and group cursors in `{STATE_DIR}/imap-state.json` (`.bak`, mode 0600, saved after every mail). A
  corrupt file uses the `.bak` and never starts fresh; a live mailbox with no state while aliases are live stops
  until `MAIL_ALLOW_FIRST_RUN=true` or `IMAP_SEED_FILE`. First run announces nothing; UIDVALIDITY change replays
  nothing; Message-ID dedupe per agent; retry, then dead letter after `max_send_retries`.
- In `live`, only aliases inside the mailbox's `live_aliases` (per folder, `from_uid` and `until_uid`) are
  delivered; `live_aliases` entries take an optional `folder`.
- Trust from the receiving server's `Authentication-Results` only (ported from AI Maestro's email bridge); spoofed
  operator mail is quarantined. **Sender rules (`from_rules`) now apply only to an authenticated sender**, on both
  transports (Mandrill: SPF pass and DKIM valid); otherwise the route's normal agent gets the mail.
- Hold list with held records and delivery when the hold lifts; bounce and complaint alerts; spam folder
  `ignore|count|deliver`; size caps, attachments streamed to disk; login pause and network backoff; shadow mode.
- `context.email.copy` and `context.email.truncated` on delivered mail. `/health` gains an `imap` object.
- New dependencies `imapflow` 2.12.2, `mailparser` 3.15.2, `tldts` 7.6.6 (pinned). Tests use a fake TLS IMAP server
  and a fake mailbox; `test:guards` has a row per IMAP guard.

## 2026-12-14 (email: outbound from the AMP pending queue)

### email-gateway 0.1.12

- `OUTBOUND_SOURCE=amp-pending` (spec 3.7, open question 11 settled): outbound requests are read from AI Maestro's
  pending queue for the gateway's AMP identity with the standard AMP pickup (`GET /api/v1/messages/pending`,
  `POST /api/v1/messages/pending/ack`), for a gateway that runs on its own machine. `files` (the local AMP inbox)
  stays the default.
- An id is acknowledged only after its request was sent, queued for a retry or answered. A ledger,
  `{STATE_DIR}/outbound-processed.json`, makes a redelivered id (crash before the ack, failed ack) an ack without a
  second send, and answers a request cut off mid-send with `[EMAIL-FAILED]` instead of sending it again.
- The gateway's AMP key may come from `amp.api_key` in the credentials file (`AMP_API_KEY` still wins); then
  `AMP_TENANT` is required at start.
- The outbound poller now also starts when there is no Mandrill key but `MAIL_SMTP_MODE` is not `off`.

## 2026-12-14 (email: SMTP send-as outbound)

### email-gateway 0.1.11

- SMTP as a second outbound transport beside Mandrill (spec `email-gateway/docs/IMAP-SMTP-TIMERS-SPEC.md` 3.7),
  behind `MAIL_SMTP_MODE=off|shadow|live` (default `off`). A `from` listed in `imap.outbound.send_as` in
  `routing.yaml` is sent through that mailbox's `smtp` host with `From:` set to the alias, in `live` mode only while
  the alias is in the mailbox's `live_aliases`. The login is the mailbox's credential, read at start. `mail-config.ts`
  now validates `smtp`, `live_aliases` and `outbound.send_as`.
- **Breaking for Mandrill users:** send-as check for both transports. A send-as alias only for the agents in its
  `agents`; any other `from` only when it routes to the requesting agent (email index, then `routes`). A `from` covered only by a tenant default, or not routed at all, is now refused with
  `[EMAIL-FAILED]`, and so is a `from` on a configured alias's domain that is not in `send_as`. Agents are compared
  by full AMP address. Before, `from` was not checked.
- Every request is checked before either transport: no line break or control character in a header field,
  plain addresses, at most 50 recipients, at most 20 attachments of 20 MB, 20 MB in all. Without Mandrill configured,
  a `from` that is not a send-as alias is refused.
- SMTP 4xx, timeouts and lost connections are retried after 1, 5 and 15 minutes with the same `Message-ID` (made
  from the AMP message id, so a resend after a crash keeps it too); 5xx, a refused login and TLS or certificate errors
  fail at once. A recipient the server refuses while it takes the others is named in `[EMAIL-SENT]` (status
  `partial`), not retried.
- A Mandrill send that throws, and an incomplete request, now answer `[EMAIL-FAILED]`; before, the request was
  deleted without an answer.
- Outbound log lines and the activity log carry the alias and the recipient domain, no longer the subject or the
  full address. New `{STATE_DIR}/sent-ledger.jsonl`, one line per send.
- New dependency `nodemailer`; tests use `smtp-server` as a fake SMTP server with TLS (no network).
- `npm run test:guards` (`scripts/guard-mutations.mjs`, spec 5.3) removes each guard in a copy of `src/` and fails
  if its test still passes; CI runs it after the tests.
## 2026-12-14 (email: one mail config schema, one inbound shape)

### email-gateway 0.1.10

- `routing.yaml` has one validated schema (`src/mail-config.ts`) for routes, tenant defaults and the new `imap`
  section (time zone, business hours, schedules, hold list, mailboxes with groups, spam folder, alerts, size caps).
  Errors stop only what they touch: the file (a secret key, a bad route), the `imap` section, or one mailbox.
- Routes can copy one alias to several agents (`agents: [a, b]`) and send one sender to another agent
  (`from_rules`). Aliases match exactly, case-insensitive, never by substring. `urgent: true` sends priority high.
- Inbound mail is one `InboundEmail` record (`src/inbound-email.ts`) delivered by `src/deliver.ts`, so content
  security, attachments and the AMP payload are shared by Mandrill and the IMAP transport (next change). The payload
  gains `context.channel.transport`, `context.email.alias` and `context.email.deliveryId`; nothing else changes for
  Mandrill. A Mandrill event copied to several agents is deduped per agent, so a retry reaches only the ones that failed.
- `PATCH /api/config/routing` keeps every other section of the file and refuses an invalid change (400) before writing.
- Unknown keys (typos) and secret-like keys anywhere in `routing.yaml` are refused; agent names must be AMP names.
- The credentials file takes a `mailboxes` section. `mandrill` may be left out only when IMAP is on and a mailbox is
  valid; then the outbound poller does not run (a reply is never deleted unanswered).
- The management UI keeps a route's other fields on edit and shows copy and sender-rule routes read-only.

## 2026-12-14 (AMP notify gateway)

### amp-notify-gateway 0.1.0 (new)

- A new gateway that holds one AMP tenant notification stream (spec 16, `tenant-notify:v1`) and wakes the AI Maestro
  agents in its allowlist with `POST /api/agents/{id}/wake` when the provider says they have mail. It never fetches,
  reads or acknowledges messages, and the wake has no content.
- Exits at start if `/v1/info` does not list `tenant-notify:v1`. Close codes as in spec 16.3.1: stops for good on
  `4001`, waits at least 60 s on `4002` / `4029`, backs off from about 1 s to 5 min otherwise. Wakes are coalesced to
  one per agent per 10 s with a trailing wake.
- Tested against a fake provider and a fake AI Maestro only.

## 2026-12-12 (AMP payloads: omit null fields)

### discord-gateway 0.1.8, email-gateway 0.1.9, google-chat-gateway 0.1.9, lark-gateway 0.1.3, slack-gateway 0.1.9, whatsapp-gateway 0.1.8

- `POST /api/v1/route` no longer sends `null`. AMP spec 04 (JSON Profile rule 1, and the Context Object for
  `sender_name`) says to omit a field whose value is unknown. `signRoute` in `src/amp-sign.ts` now drops object keys
  whose value is `null` or `undefined`, at every level of the request and its payload, before it signs, and returns
  the cleaned request also when there is no key. Every route request in the six gateways goes through it.
- Fields that now are absent when unknown include `sender_name`, `fromName`, `messageId`, `inReplyTo`,
  `in_reply_to`, and in email-gateway `context.security.spam_score` and `context.security.auth.spf` / `dkim` /
  `dmarc`. A reader must treat a missing field as unknown, as it treated `null` before.
- Array elements are kept as they are (the spec rule names fields, not array elements); objects inside arrays are cleaned.
- `src/amp-sign.ts` and its test stay the same file in every gateway. The test checks that a request with unknown
  values carries no `null` and that AI Maestro's check still verifies its signature.

## 2026-12-12 (AMP canonical JSON: integer-like keys)

### discord-gateway 0.1.7, email-gateway 0.1.8, google-chat-gateway 0.1.8, lark-gateway 0.1.2, slack-gateway 0.1.8, whatsapp-gateway 0.1.7

- `canonicalStringify` in `src/amp-sign.ts` now writes the payload JSON by hand, keys sorted by UTF-16 code units at
  every level. Rebuilding a sorted JS object put integer-like keys (`"2"`, `"10"`) first in numeric order, so a payload
  with such keys hashed differently from the AMP spec, `jq -S` and Python (spec test vector hash-004). AI Maestro
  0.107.111 signs and verifies the same way and still accepts the old order until 2027-03-01. An older AI Maestro
  refuses the new signature only for such payloads, and the gateway then retries unsigned, as before.
- The amp-sign test checks hash-004 and copies AI Maestro's new check. `src/amp-sign.ts` stays the same file in every gateway.

## 2026-12-12 (AMP route signing)

### discord-gateway 0.1.6, google-chat-gateway 0.1.7, lark-gateway 0.1.1, slack-gateway 0.1.7, whatsapp-gateway 0.1.6, email-gateway

- Every `POST /api/v1/route` now carries an AMP Ed25519 `signature`, so the gateways keep working when AI Maestro runs
  with `AMP_REQUIRE_SIGNATURES=1`. The signed text is the one AI Maestro verifies:
  `from|to|subject|priority|in_reply_to|base64(sha256(payload as JSON with sorted keys))`, with `from` the address
  registered with the key, priority `normal` and in_reply_to empty when not set.
- The key is the one auto-registration saved, `<agent dir>/keys/private.pem` beside the AMP inbox. Without it the gateway
  logs once and sends unsigned, as before.
- If AI Maestro answers a signed request with 403 `invalid_signature` (the registered address or key differs from
  what the gateway signed with), the gateway warns once, naming the address it signed as, and retries that request once
  unsigned. Without `AMP_REQUIRE_SIGNATURES` this keeps today's behavior; with it the retry is refused too.
- `src/amp-sign.ts` is the same file in every gateway; its test checks the signature with a copy of AI Maestro's check.
  whatsapp-gateway gets an `npm test` script, and the root `npm test` runs it.

## 2026-12-12

### email-gateway 0.1.7: spam signals and duplicate Mandrill retries

- Each forwarded email carries `spam_score` (Mandrill's `spam_report.score`, or `null`) and `auth: { spf, dkim, dmarc }` in `payload.context.security`, so the agent can weigh them.
- New `EMAIL_SPAM_DROP_SCORE`, unset by default (no drop). When set, mail scoring at or above it is not forwarded; it is logged as a security event and counted as `dropped` in the webhook response.
- Mandrill retries a webhook not answered in time. An inbound event whose `_id` was already forwarded, or is being forwarded, is now skipped and counted as `duplicates`. A failed forward forgets the id, so the retry is delivered. Forwarded ids are kept 24 hours in `{ATTACHMENTS_PATH}/.inbound-dedup.json` (atomic write, pruned on load and save), so a restart does not lose them. Events without `_id` are forwarded as before. Tests in `email-gateway/src/__tests__/inbound-guard.test.ts`.

## 2026-12-09 (Lark fixes after an independent check)

- lark-gateway: a reply on an old thread is not sent when the person's slug now names a different Lark user.
- lark-gateway: queued message files no longer hold Lark's verification token (card-action files already did not).
- Docs: ALLOW_NO_ADMIN_TOKEN (lark README, .env.example and, in a follow-up, the root README, which wrongly said the gateway only warns), the live-Lark note, and the inbound retry limit (100 attempts, not eight).

## 2026-12-09

### lark-gateway 0.1.0 (new), by Camilo Caceres (#13)

Connects one Lark/Feishu bot app to AI Maestro through AMP over Lark's persistent long connection: per-person
`open_id` routing (agents see a person slug, never the raw id), prompt-injection scanning, a durable inbound queue with
24-hour dedupe, thread context, attachments both ways, Markdown cards and buttons, owner-checked card actions, progress
reactions, retries with parking, management endpoints and Docker packaging. Run against a live Lark app by the author;
see `lark-gateway/README.md` for the Console setup and the smoke procedure.

Changed in review, before merge:

- Routing in `routing.yaml` decides every time. An agent can no longer reach a person through an old thread after the
  person was moved to another agent, removed or disabled; the same goes for a person's replies to old messages and for
  clicks on old buttons.
- A button's value always reaches the agent wrapped and scanned as outside content.
- HTTP callback mode (opt-in) needs `LARK_ENCRYPT_KEY` as well, so Lark signs each request, and refuses requests older
  than five minutes. The verification token is no longer written into the queue files.
- An agent's attachment URL is fetched only as AI Maestro's own attachment route at `AMP_MAESTRO_URL`, without
  redirects, and downloads stop at 25 MB while reading instead of after.
- A wrong or rotated `AMP_API_KEY` (401) and a Lark rate limit (230020) are retried instead of parking messages.
- A message AMP accepted while the gateway was stopping is not sent again after the restart; the inbound queue drains
  in arrival order.
- The management API refuses to start open on a non-loopback address (B017), as in the other gateways.
- `ws` updated for GHSA-37g9-w4hg-h9qr; a duplicate example routing file removed.

## 2026-12-02

### Fix: a gateway no longer starts with an open API on the network (B017)

Gateway versions: slack-gateway 0.1.6, email-gateway 0.1.6, discord-gateway 0.1.5, whatsapp-gateway 0.1.5, google-chat-gateway 0.1.6.

A gateway bound to a non-loopback address with no `ADMIN_TOKEN` used to start with a warning, and anyone who could reach the port could use the management API. It now refuses to start and says why. It still starts when a token is set, when it is bound to loopback, or when `ALLOW_NO_ADMIN_TOKEN=true` says the port is reachable from loopback only. `docker-compose.yml` sets that flag, because it publishes each port as `127.0.0.1:PORT:PORT` while the image binds `0.0.0.0` inside the container. A plain `docker run -p PORT:PORT` without a token now stops. Hostnames other than `localhost` count as non-loopback (no DNS lookup), which only errs on the safe side. Tests in each gateway's `bind-address.test.ts`.

## 2026-10-28 (4)

### Fix: a reply could fail with "No such file or directory" in the gateway inbox

Gateway versions: slack-gateway 0.1.5, email-gateway 0.1.5, discord-gateway 0.1.4, whatsapp-gateway 0.1.4, google-chat-gateway 0.1.5.

The outbound poller removed a sender folder in the gateway inbox as soon as it was empty. `amp-send.sh` creates that folder and writes the message a moment later (after its content checks), so a poll landing in that gap deleted the folder and the agent reply failed with "No such file or directory". An empty folder is now removed only after it has been unchanged for 60 seconds. Found on a real run: a Claude Code agent could not deliver a reply to the Google Chat gateway. No automated test covers the timing; the type checks and the existing tests pass.

## 2026-10-28 (3)

### Fix: gateways discover the AMP tenant from AI Maestro

Gateway versions: slack-gateway 0.1.4, email-gateway 0.1.4, discord-gateway 0.1.3, whatsapp-gateway 0.1.3, google-chat-gateway 0.1.4.

On a fresh AI Maestro install the auto-registration used tenant `default` and AI Maestro refused it (`invalid_field`, "configured for organization ...").
AI Maestro only registers agents under its organization, and the organization is the tenant. Now, in every gateway's `amp-bootstrap`:

- `AMP_TENANT` is optional. When unset, the tenant is the organization from `GET /api/organization` (older servers: the provider domain from `/api/v1/info` or `/.well-known/agent-messaging.json`). `AMP_TENANT` still overrides.
- If registration fails with `invalid_field` and `details.expected_tenant`, it retries once with that tenant and logs it.
- If AI Maestro answers `organization_not_set` (or reports no organization), it prints how to set one (dashboard, or `POST /api/organization {"organization":"<name>"}`) and waits with backoff capped at 60s, logging at most once a minute, then continues by itself once the organization is set. It does not exit, so a process manager does not crash-loop.
- The saved registration file is named after the domain AI Maestro returns in the address, not a hard-coded `default.aimaestro.local`.
- The shared logic is in `src/amp-tenant.ts` (identical in all five packages). New tests with a fake fetch cover discovery, the retry and the wait loop in slack, discord, email and google-chat. whatsapp-gateway has no test setup; its copy of `amp-tenant.ts` is byte-identical and is covered by those tests.

### Fix: Google Chat shared-app prefix is Markdown bold

Gateway versions: google-chat-gateway 0.1.4.

Replies from a shared app were prefixed `*[agent]*`. Chat apps now default to standard Markdown, where a single asterisk is italic, so the prefix is now `**[agent]**`. Dedicated apps are unchanged (no prefix).

## 2026-10-28 (keyless Chat tokens)

### Feature: Google Chat gateway can run without a key file on a cloud VM

Gateway versions: google-chat-gateway 0.1.3.

On a Google Cloud VM the machine's token carries only the broad cloud-platform scope, which the Chat API refuses ("insufficient authentication scopes"). Set `GCHAT_IMPERSONATE_SA` (or `impersonateServiceAccount` in `bots.json`) to a service account email and the gateway asks Google for short-lived `chat.bot` tokens for that account with the machine's own login, so no key file has to be created or stored. The machine's account needs `roles/iam.serviceAccountTokenCreator` on that service account, and the IAM Credentials API must be enabled. Key files and ADC keep working as before. One new test (28 total).

## 2026-10-28 (2)

### Fix: Docker port mapping, configurable bind address

Gateway versions: slack-gateway 0.1.3, email-gateway 0.1.3, discord-gateway 0.1.2, whatsapp-gateway 0.1.2,
google-chat-gateway 0.1.2.

Every gateway bound its HTTP server to `127.0.0.1`, which inside a container is the container's own loopback, so the
published port never connected. Now:

- The bind address comes from `BIND_ADDRESS` (or `HOST`), default `127.0.0.1`, so runs outside a container are unchanged.
- Each Dockerfile sets `BIND_ADDRESS=0.0.0.0` (container only). `docker-compose.yml` already publishes `127.0.0.1:PORT:PORT`,
  so the host side stays loopback-only. No Dockerfile or compose health check existed, so none changed.
- A non-loopback bind with `ADMIN_TOKEN` unset logs a loud `[SECURITY WARNING]` at startup (the process still starts).
- slack-gateway: `POST /api/slack/send` now returns 403 when `ADMIN_TOKEN` is unset, like the PATCH config routes, so an
  unauthenticated API cannot post to Slack. Set `ADMIN_TOKEN` to keep using it.
- New `src/bind-address.ts` in each gateway, with tests in discord, slack, email and google-chat (whatsapp has no test setup).

## 2026-10-28

### Security: dependency and Node updates, 2026-10-28

Gateway versions: slack-gateway 0.1.2, email-gateway 0.1.2, discord-gateway 0.1.1, whatsapp-gateway 0.1.1,
google-chat-gateway 0.1.1. Message routing and behaviour are unchanged. `npm audit` is at 0 in every package
(it was 2 high at the repo root, 9 in slack, 11 in discord, 6 in email, 13 in the email UI, 17 in whatsapp, 6 in google-chat).

**Node.** CI, Docker base images and `engines` move to Node 24 (`engines`: `^22.23.4 || >=24.22.1`), the lines that carry the
October 21 2026 Node.js security release. Node 20 is end of life. `@types/node` is now ^24.

**GitHub Actions.** `actions/checkout` and `actions/setup-node` move to v7; the workflow `permissions` are `contents: read`.

**Code.** email-gateway: the attachment folder and file names built from the sender's `Message-Id` header and attachment
names could be `..`. They now go through `safeSegment`, so they stay one plain path segment (new tests).

**Dependencies fixed, by package (advisory ids from `npm audit`):**

- critical: proxy-addr (GHSA-jqcg-44mw-7w3h, via express; slack, discord, email, whatsapp); protobufjs (12 advisories
  including GHSA-xq3m-2v4x-88gg arbitrary code execution; whatsapp, forced to ^7.6.6 for the libsignal copy with an
  `overrides` entry); @whiskeysockets/baileys (GHSA-qvv5-jq5g-4cgg, whatsapp, now 6.7.24).
- high: axios (about 37 advisories, SSRF/proxy bypass, prototype pollution, header injection; slack, whatsapp);
  body-parser (GHSA-v422-hmwv-36x6, GHSA-27r3-jxmh-p828); path-to-regexp (GHSA-37ch-88jc-xwx2, GHSA-j3q9-mxjg-w52f,
  GHSA-27v5-c462-wpq7); ws (GHSA-58qx-3vcg-4xpx, GHSA-96hv-2xvq-fx4p); undici (20 advisories, discord via discord.js);
  lodash (GHSA-r5fr-rjxr-66jc, GHSA-f23m-r3pf-42rh, discord); form-data (GHSA-hmw2-7cc7-3qxx); music-metadata (6) and
  sharp (3) in whatsapp; brace-expansion and js-yaml at the root (dev tooling).
- email UI (dev build tools): vite (9 advisories), postcss (4), rollup (GHSA-mw96-cpmx-2vgc), picomatch,
  browserslist, nanoid, source-map-js; react-router-dom moves 6 to 7 (GHSA-wrjc-x8rr-h8h6, GHSA-337j-9hxr-rhxg,
  GHSA-2j2x-hqr9-3h42, GHSA-jjmj-jmhj-qwj2), the UI builds unchanged.
- moderate: express and qs (4 advisories, e.g. GHSA-w7fw-mjwx-w883), follow-redirects (GHSA-r4q5-vmmm-2653),
  yaml (GHSA-48c2-rrv3-qjmp), file-type (2), discord.js and @discordjs/rest; uuid (GHSA-w5hq-g745-h8pq) in
  google-chat, fixed by @google-cloud/pubsub 4 to 6.
- low: esbuild (GHSA-g7r4-m6w7-qqqr, dev server), @babel/core (GHSA-4x5r-pxfx-6jf8).

## 2026-10-28 (Google Chat gateway)

### google-chat-gateway 0.1.0 (new)

Connects Google Chat to AI Maestro agents. Events come in through a Cloud Pub/Sub pull
subscription (no public URL), answers go out through the Chat REST API.

- **Two identity modes in one process.** A shared Chat app routes by `@AIM:agent` tag, thread affinity, then a default
  agent. A dedicated Chat app per agent (one Cloud project each, because Google allows one app per project and the app
  is the identity people see) always goes to its agent. `bots.json` mixes both.
- Reads both event formats (Workspace add-on and classic), de-duplicates redeliveries, ignores other apps' messages.
- Prompt-injection screening and the operator allowlist (`OPERATOR_GCHAT_USERS`) as in the other gateways.
- Agents can start a conversation with a space, a user or an email through `context.gchat.to`.
- Long answers are split under Google's 32,000-byte limit and posted in the same thread.
- Same retry policy and undeliverable folder as the Slack gateway, with Google status codes.
- Tested with fake events only (19 tests). Not yet run against a live Workspace; see the README for the items to verify.

## 0.1.1 - 2026-10-09

### slack-gateway 0.1.1, email-gateway 0.1.1

Log volume and retry fixes. A permanent Slack error used to retry every 3 s and
log the whole error object each time, which filled a disk (13 GB pm2 log).
Message routing and what gets delivered are unchanged.

- Slack outbound: failed posts now back off per file (3 s, 6 s, 12 s ... capped
  at 5 min). Errors about that one message (`channel_not_found`, `not_in_channel`,
  `invalid_blocks`, `is_archived`, `message_too_long` and a few siblings) park the
  file in `undeliverable/` at once. An unrecognised Slack error about the message
  parks it after 20 failed attempts or 24 h. Workspace-level failures (`invalid_auth`,
  `token_revoked`, `token_expired`, `account_inactive`, rate limits) and network
  failures never park anything: they back off to the 5 minute cap and keep retrying,
  so a revoked token or an outage cannot push the whole queue out of retry. One log
  line per transition instead of one per attempt.
- Slack: Bolt now uses a rate-limited logger, so repeated socket-mode warnings
  ("pong wasn't received", `getaddrinfo EAI_AGAIN`) log once per 5 minutes with
  a "repeated N times" summary.
- Email outbound: unparseable files move to `undeliverable/` instead of being
  logged every 30 s forever; incomplete reply payloads log keys only.
- Email server: HTTP log is method, path and status only, `/health` is skipped;
  per-email logging cut from 6-9 lines to 2-3; error objects reduced to
  `err.message`; flagged injection text truncated to 80 characters.
- Both: error objects in log lines are reduced to one line of at most 300
  characters (`errLine`); new shared helpers `log-hygiene.ts` (identical copy in
  each gateway) and `retry-policy.ts` (Slack).
- Tests: added `npm test` to slack-gateway and email-gateway; the root
  `npm test` and `npm run typecheck` now cover all three.
