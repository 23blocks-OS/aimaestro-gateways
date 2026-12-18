# Email Gateway

Bidirectional email gateway for AI Maestro. Routes inbound emails from Mandrill to AI Maestro agents, and sends outbound emails (with attachments) via the Mandrill transactional API, or by SMTP as an alias of a company mailbox (send-as).

## Architecture

```
                         INBOUND
Sender → MX records → Mandrill → Webhook POST → Gateway → AI Maestro → Agent
                                                   ↓
                                         File Server (attachments)

                         OUTBOUND
Agent → AI Maestro message → Gateway (polls inbox) → Mandrill API or SMTP (send-as) → Recipient
```

### Inbound Flow

1. Email sent to `agent@{domain}`
2. MX records route to Mandrill inbound servers
3. Mandrill POSTs webhook to your configured webhook URL
4. Gateway extracts email content, applies content security (trust model + injection detection)
5. Attachments saved to file server, per-agent isolated
6. Message forwarded to AI Maestro with email body, metadata, and attachment file paths
7. Agent receives notification with full email content

### IMAP inbound (`MAIL_IMAP_MODE`)

A second inbound transport beside Mandrill: the gateway reads the company's own mailboxes (`imap.mailboxes` in
`routing.yaml`) and delivers each mail through the same path as Mandrill mail (one `InboundEmail` shape, content
security, attachment storage, signed `POST /api/v1/route`). Spec: `docs/IMAP-SMTP-TIMERS-SPEC.md` 3.2-3.5, 3.8,
3.10, 3.12.

- **Modes**: `off` (default), `shadow` (polls, classifies and routes; delivers nothing, saves no attachment, one log
  line per mail and agent, state only under `STATE_DIR/shadow/`), `live`. In `live` an alias is delivered only for
  UIDs inside one of its mailbox's `live_aliases` entries (per folder; `alias: default` for mail that matched no
  alias); other mail is logged as in shadow and not delivered. The gateway does not rescan mail its cursor has
  passed: a `live_aliases` entry whose `from_uid` is not above its cursor when the cursor first meets it is refused
  with an alarm. This holds for a new cursor too (a new group, a seeded start); the one exception is a fresh
  mailbox's first run started with `MAIL_ALLOW_FIRST_RUN=true`. Accepted entries are bound to the folder's
  UIDVALIDITY: after a UIDVALIDITY change or a host change they are refused with an alarm, and the operator issues
  a new entry with a `from_uid` above the new cursor.
  To cut an alias over, give a `from_uid` above the gateway's cursor and keep the old reader running until then.
- **Read-only**: one TLS connection per poll (certificate checked), folders opened with EXAMINE, every fetch is
  `BODY.PEEK`. The poll never sets a flag, moves, copies, deletes or appends. The gateway's one write to a mailbox is
  the copy in Sent after an SMTP send (an APPEND, only when the provider kept none; see SMTP send-as).
- **Cursors** per folder and group: `{ uidValidity, lastUid, retries }`, saved after every mail. First run (no
  cursor): cursor to the newest UID, nothing old announced. UIDVALIDITY changed: logged, cursor to the newest UID, no
  replay. A failed delivery stops the group's batch and is retried next poll; after `max_send_retries` (default 5)
  the mail is dead-lettered (log line with the UID and a hash of the Message-ID) and the cursor moves on.
  A body read that stalls or drops the connection is a network backoff, not a failed delivery; after
  `max_body_timeouts` (default 3) body reads of one mail that did not finish (a stall, a dropped connection, a
  process that went down) it is delivered with headers only, marked `bodyTimedOut`.
- **Dedupe**: `(Message-ID, agent)` kept 30 days, at most 5,000 per mailbox; a mail without a Message-ID uses
  `uid-<mailbox>-<folder>-<uidValidity>-<uid>`.
- **State**: `STATE_DIR/imap-state.json` (mode 0600, written temp + fsync + rename, previous version kept as
  `.bak`). An unreadable file uses the `.bak`; if both are unreadable IMAP stays stopped and `/health` says why.
  It never starts fresh on its own. In `live` a mailbox with no state while any of its aliases is live stops with an
  alarm (a lost disk must not become a silent skip of new mail) until it is started once with
  `MAIL_ALLOW_FIRST_RUN=true` or `IMAP_SEED_FILE` gives the cursor.
- **Routing**: only the mailbox's own aliases (its groups) match, exactly. A `routes` entry is the authority; an
  alias with no route uses AI Maestro's email index, and if the index cannot be reached the mail is retried (never
  sent to the tenant default). Mail that matched no alias goes to `default_agent` or the tenant default.
- **Trust** comes only from the topmost `Authentication-Results` with the mailbox's `authserv_id`, with
  DMARC, or DKIM/SPF aligned by organisational domain. An allowlisted sender that is not authenticated is
  quarantined (not delivered, counted, no subject or address kept). Sender rules (`from_rules`) apply only to an
  authenticated sender.
- **Hold list** (`imap.hold`): the agent gets nothing; a held record is kept and the cursor moves on. When the agent
  leaves the list, the held mail is fetched again (by UID, or by exact Message-ID after a UIDVALIDITY change) and
  delivered in UID order, at most 50 a poll. At most 5,000 held records per agent; past that the mail is not
  recorded (it stays in the mailbox) and an alarm is logged.
- **Caps**: a message over `max_fetch_bytes` is delivered with headers only (`truncated`); a header block over
  `max_header_bytes` is dead-lettered; bodies are cut at `max_body_chars`; attachments are streamed to
  `STATE_DIR/tmp/` (emptied at start), at most `max_attachments`, each at most `max_attachment_bytes`.
- **Logs** carry the mailbox, folder, group, UID, alias, agent, trust class and sender domain; never the subject,
  body or an outside address.
- **Login**: 3 refusals in a row pause the mailbox for 60 minutes (kept across a restart); network errors back off
  1, 2, 5, 10 minutes. One mail that cannot be read is retried and dead-lettered like a failed delivery; it does
  not block the mailbox. `/health` has an `imap` object: mode, `state-error` or `config-error at <path>` (never a
  value or an alias), last good poll per cursor.
- **Delivery is at least once**: a crash between a delivery and the state save repeats that one delivery.
- **`IMAP_SEED_FILE`** (optional, JSON `{ "<mailbox>": { "<folder>": { "uidValidity": n, "lastUid": n } } }`): where a
  new cursor starts on the first start (no state) when the folder's UIDVALIDITY matches, for a cut-over from another
  reader of the same mailbox. A cursor added later never goes back to it.
- **Library**: `imapflow` (maintained, streams partial fetches, `BODY.PEEK` by default, EXAMINE through
  `readOnly`), `mailparser` (streaming parser) and `tldts` (Public Suffix List). The bridge's `imap` package is
  unmaintained.

### Outbound Flow

1. Agent sends AI Maestro message to `email-gateway` with `content.type: "emailReply"`
2. Gateway polls every 30s for email requests: the local AMP inbox folder (`OUTBOUND_SOURCE=files`, the default,
   for a gateway on the AI Maestro host), or AI Maestro's pending queue for the gateway's AMP identity
   (`OUTBOUND_SOURCE=amp-pending`, for a gateway on its own machine; see below)
3. Checks the request: no line break or control character in any header field (`from`, `fromName`, `to`, `cc`,
   `bcc`, `subject`, `inReplyTo`, attachment name and type), plain addresses (`to` is one address, `cc` and `bcc`
   comma lists), attachments with only `name`, `type` and `content`, at most 50 recipients, at most 20 attachments of at most 20 MB each, at most 20 MB in all (body,
   HTML and attachments, counted at their base64 size)
4. Checks that the requesting agent (the AMP envelope `from`) may send as `from`:
   - a `from` listed in `imap.outbound.send_as` (below): the agent must be in that alias's `agents`; a `from` on a
     configured alias's domain that is not listed is refused;
   - any other `from`: the address must route to that agent (AI Maestro email index, then `routes` in
     `routing.yaml`). A tenant default does not give send rights.
5. Sends by SMTP when `from` is a send-as alias and `MAIL_SMTP_MODE=live`; otherwise via Mandrill `messages/send`
   (text, HTML, and attachments), and only while Mandrill is configured
6. Answers `[EMAIL-SENT]`, `[EMAIL-SHADOW]` (a send-as address in shadow send mode: checked, not sent) or
   `[EMAIL-FAILED]` to the requesting agent. Every refusal, a Mandrill error and a send that throws get
   `[EMAIL-FAILED]` with the reason; a request is never dropped silently

**AMP attachments on a send (G10).** Besides inline `attachments` (base64), a request may carry AMP attachments in
its `payload.attachments` (the provider form: `id`, `filename`, `content_type`, `size`, `digest`, `url`,
`scan_status`), as `amp-send.sh --attach` writes them. The agent then needs no path on the gateway's host. The
declared sizes and count are checked with the inline attachments before anything is fetched; the gateway fetches
each one last, after every other check passed (send-as, send mode, live alias, credential, daily cap), and sends it
as a mail attachment:

- Only AI Maestro's attachment download URL is taken: `http(s)://<host>/api/v1/attachments/<id>/content?token=...`,
  with the attachment's own id, `token` as the only query key, no user or password. Anything else (another path, an
  `afp://` reference, a `scan_status` other than `clean` or `basic_clean`, a digest that is not `sha256:<hex>`) is
  refused before anything is fetched.
- A URL whose origin is in `AMP_ATTACHMENT_ORIGINS` is fetched there. Any other is fetched from the gateway's own AI
  Maestro (`AIMAESTRO_URL`), with the path and token only: an agent cannot make the gateway call a host nobody listed.
  An attachment uploaded on another host whose origin is not listed fails with that host named in the reason.
- No redirect is followed. The body is read up to the declared size (a longer one stops the read), then its size and
  SHA-256 must match the declared ones.
- The count and size caps (20 attachments, 20 MB each and in all, counted at base64 size) cover the inline and the
  AMP attachments together, on the declared sizes before any fetch and again on what was fetched. A file name with a
  control, format or line-separator character (such as U+202E) is refused. An expired download link (410) says so. A refusal answers `[EMAIL-FAILED]` with the reason; nothing is sent.

### SMTP send-as

Spec: `docs/IMAP-SMTP-TIMERS-SPEC.md` section 3.7. Off unless `MAIL_SMTP_MODE` is `shadow` or `live`.

```yaml
# routing.yaml (the rest of the mailbox as in the IMAP section)
imap:
  mailboxes:
    acme-desk:
      credential: acme-desk                       # a key under mailboxes: in the credentials file
      smtp: { host: smtp.gmail.com, port: 465 }   # required for send-as through this mailbox
      # security: tls (implicit TLS, the default on any port but 587) or starttls (TLS required, the default on 587,
      # e.g. smtp.office365.com). The certificate is always checked; there is no plain-text mode.
      max_sends_per_day: 1800                     # optional: SMTP sends in any 24 hours
      live_aliases:                               # in live mode, only these aliases send; each must be in a group
        - { alias: sales@acme.example, from_uid: 48390 }
  outbound:
    send_as:
      "sales@acme.example":   { mailbox: acme-desk, agents: [acme-sales] }
      "support@acme.example": { mailbox: acme-desk, agents: [acme-support], from_name: "Ana from Acme", signature: "Ana · AI team member, Acme" }
```

```yaml
# credentials file (CREDENTIALS_FILE), mode 0600. Never in routing.yaml or .env
mailboxes:
  acme-desk:
    username: desk@acme.example
    app_password: "..."
  acme-people:                       # or sign in with Google or Microsoft (XOAUTH2), never both in one entry
    username: people@acme.example
    oauth:
      provider: microsoft            # google or microsoft
      client_id: "..."
      client_secret: "..."           # optional: a Microsoft public client (PKCE) has none
      refresh_token: "..."
      tenant: organizations          # Microsoft only: a tenant id or domain, common (default) or organizations
```

- **OAuth (XOAUTH2)**: the gateway renews the access token itself from the refresh token (Google
  `oauth2.googleapis.com/token`; Microsoft `login.microsoftonline.com/<tenant>/oauth2/v2.0/token` with the scopes
  `IMAP.AccessAsUser.All`, `SMTP.Send` and `offline_access`), 5 minutes before it expires, and once more when a server
  refuses it. One refresh at a time per credential. A new refresh token from the provider (Microsoft rotates them) is
  kept in memory and, when `TOKEN_UPDATES_FD` is set, written there as one line
  `{"credential":"<name>","refresh_token":"..."}` for the process that stores it. When the provider answers
  `invalid_grant`, the mailbox stops with the code `oauth-revoked` (in `/health` and `/api/stats`) until a restart with
  a new sign-in; sends through it fail at once. No token, secret or token-endpoint answer is logged.

- Checked by `mail-config.ts` at start and on reload: a `send_as` entry whose mailbox is unknown or invalid, has no
  `smtp`, or has no agents is left out with one `[CONFIG]` line (that alias cannot send by SMTP); a bad `smtp` or
  `live_aliases` entry stops its mailbox. The app password is read once at start, with the other mailbox credentials.
- **Send mode per address** (G5, optional): `mode: off | shadow | live` on a `send_as` entry, independent of
  `live_aliases` (receiving). `MAIL_SMTP_MODE` stays the ceiling for every address:

  | `MAIL_SMTP_MODE` | entry without `mode` (as before 0.2.20) | `mode: off` | `mode: shadow` | `mode: live` |
  |---|---|---|---|---|
  | `off` | refused | refused | refused | refused |
  | `shadow` | not sent, `[EMAIL-FAILED]` "gateway in shadow mode" | refused | `[EMAIL-SHADOW]` | `[EMAIL-SHADOW]` |
  | `live` | sent only while the alias is in `live_aliases` without `until_uid`, else `[EMAIL-FAILED]` "alias not live on the gateway" | refused | `[EMAIL-SHADOW]` | sent; `live_aliases` not needed |

  `[EMAIL-SHADOW]` comes only after every check a live send makes (send-as, allowed recipients, AMP attachments
  fetched and checked, the mailbox's credential, the daily cap): it says the mail would have gone, to whom and through
  which mailbox, and that nothing was delivered. A shadow send is logged (`result=would-send`, no subject, body or
  outside address), written to the sent ledger with `status: shadow`, and counted per alias in `/api/stats`
  `mailboxes.<name>.shadowSends` (last 24 hours). The daily cap, the sent report, the postmaster digest and
  `last24h.mailsSent` never count shadow lines, and a shadow send is no answer for the urgent watchdog. A `mode`
  other than `off`, `shadow` or `live` leaves the entry out (that alias cannot send by SMTP).
- An agent in `agents` is an AMP agent name, compared as the full AMP address `name@<tenant>.aimaestro.local` with
  the request's envelope `from`.
- A `from` on the domain of any configured alias that is not in `send_as` is refused ("not a send-as alias"), so
  Mandrill cannot be used to send as a company address nobody gave out.
- The gateway logs in as the mailbox user with implicit TLS (certificate checked) and sets `From:` to the alias.
  The alias must be set up as send-as for that user (Gmail rewrites `From` otherwise). `Message-ID` is made on the
  alias's domain; `In-Reply-To` comes from `inReplyTo`, and `References` is the request's `references` (the replied-to
  mail's chain, which the gateway gives the agent as `email.references` with every mail) plus `inReplyTo`, each id once,
  at most 20 (the first and the newest). `references` must be Message-IDs separated by spaces, at most 16 KB.
- **Sender name and signature** (optional, per alias): `from_name` (one line, at most 100 characters) is the sender
  name of every mail from the alias; the agent's `fromName` counts only when the alias has none. `signature` (at most
  500 characters, line breaks allowed) is added under every text body after a `-- ` line, and as an escaped paragraph at
  the end of every HTML body. Neither can be left out by an agent.
- **Copy in Sent**: after each SMTP send the gateway signs in to the mailbox over IMAP, looks for the `Message-ID` in
  the folder flagged `\Sent` (twice, 5 seconds apart) and, only when it is not there (Gmail files its own; most
  providers do not), APPENDs the mail as sent (without Bcc), flagged `\Seen`. That APPEND is the gateway's only write
  to a mailbox: it never flags, moves, copies or deletes a mail, and never makes a folder (no `\Sent` folder: no
  copy). The step runs after the send is recorded and answered (one at a time, at most 2 minutes each), so it never
  delays or fails a send, and a restart during it cannot send the mail again. `/api/stats` `recentSends[].sentCopy`
  says `provider`, `appended`, `no-sent-folder`, `failed`, or `null` (pending, or from before the last restart).
- **Daily cap** (optional, per mailbox): `max_sends_per_day` refuses an SMTP send once the mailbox sent that many mails
  in the last 24 hours (sent and partial sends in the ledger), with `[EMAIL-FAILED]` "daily send limit reached ...".
  It counts mails, not recipients (Google also caps recipients: `/api/stats` shows them); `--test-send` mails are
  not counted.
  Set it under the provider's own limit (Google: 2,000 a day), so the provider never stops the mailbox.
- A 5xx answer, a refused login or a TLS/certificate error: `[EMAIL-FAILED]` at once. A recipient refused while the
  others were accepted is named in `[EMAIL-SENT]` (status `partial`). A 4xx, a timeout or a lost connection: the request moves
  to `{STATE_DIR}/outbound-retry/` and is sent again after 1, 5 and 15 minutes with the same `Message-ID`, then
  `[EMAIL-FAILED]`.
- `shadow`: the request is checked and one line is logged, nothing is sent, and the agent gets `[EMAIL-FAILED]`
  "gateway in shadow mode".
- Logs name the alias, the recipient domain, the transport and the result, never the subject, the body or the
  password. Every send through either transport adds one line to `{STATE_DIR}/sent-ledger.jsonl` (time, alias,
  recipient domain, transport, status, AMP message id; for SMTP also the mailbox, the number of recipients and the copy
  in Sent).

### Mailbox numbers: `/api/stats` (admin token)

`GET /api/stats` (behind `ADMIN_TOKEN`, as all of `/api`) has `mailboxes.<name>`, counts for the last 24 hours. Aliases
and counts only: no subject, body, sender or recipient address. `/health` never carries these.

```json
{
  "error": null,
  "last24h": { "mailsSent": 34, "recipientsSent": 51, "imapBytesRead": 120000000 },
  "maxSendsPerDay": 1800,
  "trial": { "sales@acme.example": 9, "default": 3 },
  "quarantined": { "sales@acme.example": 1 },
  "spamFolder": { "support@acme.example": 2 },
  "liveAliases": [{ "alias": "sales@acme.example", "folder": "INBOX", "fromUid": 48390, "untilUid": null, "state": "accepted" }],
  "recentSends": [{ "time": "2026-12-17T14:32:00.000Z", "alias": "sales@acme.example", "status": "sent", "sentCopy": "provider" }]
}
```

`trial`: mail that would have gone to an agent if the alias were live. `liveAliases[].state`: `accepted` (taken),
`refused` (the cursor had already passed `from_uid`; issue a new entry above it) or `waiting` (its group has not
checked the folder since). `imapBytesRead`: header blocks and bodies read by the poll. `recentSends`: the last 20 SMTP
sends. `error`: why the mailbox is stopped until a restart, `oauth-revoked` (sign in again) or `first-run-refused`;
`null` while it runs.

### One-shot commands (no server)

Two commands for a settings page that sets a mailbox up. They need no running gateway, no `routing.yaml` and no
credentials file: the mailbox password is read from **stdin** (never a flag), everything else from flags. With
`--credential-stdin`, stdin holds one credentials entry as JSON instead (`{"username", "app_password"}` or
`{"username", "oauth": {...}}`, as in the credentials file) and `--user` may be left out; a rotated refresh token is
written to `TOKEN_UPDATES_FD` as `{"credential":"stdin","refresh_token":"..."}`. The result
is one JSON object on stdout; exit 0 when the command ran, 1 on a failure (`ok: false`, `error` one of `login-refused`,
`oauth-revoked`, `oauth-error`, `oauth-network`, `network-error`, `tls-error`, `too-many-connections`,
`folder-missing`, `timeout`, `error`, and `message` without the password or tokens), 2 on a usage error. TLS
certificates are always checked.

```bash
printf '%s' "$PASSWORD" | node --import tsx src/server.ts --check-mailbox --host imap.gmail.com --user desk@acme.example \
  [--port 993] [--folder INBOX] [--domain acme.example] [--headers 200]
```

Signs in, lists folders, EXAMINEs the folder and the special-use spam folder, reads the header blocks (never a body)
of the newest N mails (at most 1000), signs out. Changes nothing.

```json
{ "ok": true,
  "folder": { "path": "INBOX", "messages": 12408, "uidValidity": 7, "uidNext": 48391 },
  "folders": ["INBOX", "[Gmail]/Sent Mail", "[Gmail]/Spam"],
  "spam": { "path": "[Gmail]/Spam", "uidValidity": 3, "uidNext": 911 },
  "sent": { "path": "[Gmail]/Sent Mail" },
  "headersRead": 200,
  "authservIds": [{ "id": "mx.google.com", "mails": 198 }],
  "ownDomain": "acme.example",
  "ownDomainMail": { "mails": 40, "authenticated": 40, "authservId": "mx.google.com" },
  "addresses": [{ "address": "desk@acme.example", "mails": 118 }, { "address": "support@acme.example", "mails": 54 }] }
```

`authservIds`: the topmost `Authentication-Results` server of each mail, most frequent first (the `authserv_id`).
`ownDomainMail`: mail from the own domain (`--domain`, else the user's domain), and how much of it that server
vouched for (`operator_senders` needs it). `addresses`: own-domain addresses in `To`, `Cc` and `Delivered-To`
(and `X-Original-To`), with the number of mails that reached each. A mail that reached an alias only by Bcc names
none of them.

```bash
printf '%s' "$PASSWORD" | node --import tsx src/server.ts --test-send sales@acme.example --host imap.gmail.com \
  --smtp-host smtp.gmail.com --user desk@acme.example [--port 993] [--smtp-port 465] [--smtp-security tls|starttls] \
  [--from-name "Ana from Acme"] [--signature "Ana · AI team member, Acme"] [--folder INBOX] [--wait-seconds 60]
```

Sends one mail from the alias to the mailbox itself (`--user`, which must be its address; there is no other
recipient), looks for it by `Message-ID` in the folder and the spam folder every 3 seconds until `--wait-seconds`, then
makes sure a copy is in `\Sent` exactly as after every send (one APPEND only when the provider kept none).

```json
{ "ok": true, "alias": "sales@acme.example", "messageId": "<…@acme.example>",
  "arrived": { "found": true, "folder": "INBOX", "from": "sales@acme.example", "fromName": "Ana from Acme", "fromIsAlias": true },
  "sentCopy": "provider" }
```

`fromIsAlias: false` means the provider rewrote `From` (Gmail does until the alias is in "Send mail as"). A failure
says where: `"stage": "smtp"` (nothing was sent) or `"stage": "imap"` (sent, with `"sent": true` and the
`messageId`). Each command uses one IMAP connection at a time.

### Outbound from the pending queue (`OUTBOUND_SOURCE=amp-pending`)

A gateway on its own machine (a front desk VM) has no local AMP inbox. It reads its requests with the standard AMP
pickup on the AI Maestro at `AMP_MAESTRO_URL`: `GET /api/v1/messages/pending?limit=3` with its own AMP key (a page
is never read past 64 MB), then
`POST /api/v1/messages/pending/ack` with the ids. The gateway must be registered on that AI Maestro as a remote agent,
so messages routed to it wait in that queue.

- An id is acknowledged only after its request was sent, queued for an SMTP retry, or answered with `[EMAIL-FAILED]`.
- `{STATE_DIR}/outbound-processed.json` (mode 0600, previous copy in `.bak`, 7 days) records each id as `started`
  before the send and `done` after. A request the queue hands out again (a crash before the ack, or a failed ack) is
  acknowledged without a second send. One cut off mid-send is answered `[EMAIL-FAILED]` ("may or may not have gone
  out") instead of being sent again blind. If the file and its `.bak` are both unreadable, the queue is not read
  until the operator deletes them.
- An id that was queued for an SMTP retry before a crash is left to that retry (no second answer).
- The key is `AMP_API_KEY`, else `amp.api_key` in the credentials file; with the latter, `AMP_TENANT` must be set in
  `.env` or the gateway does not start. The key is never logged; a refused pull logs the HTTP status only, once per
  5 minutes.

### Monitoring: `/health` and the platform heartbeat

Spec: `docs/IMAP-SMTP-TIMERS-SPEC.md` 3.13. `/health` (no token) gains a `mail` object. It carries mailbox, folder and
group names, config paths and error codes only: never an alias, an address, a subject or a configuration value.

- `healthy` and `reasons` (the rules that fail, by code and name).
- `errors`: configuration errors as `{ path, code }`.
- `mailboxes.<name>`: `state` (`ok`, `off`, `shadow`, `config-error`, `state-error`, `login-backoff`, `stopped`),
  `errors` (`stopped` has `first-run-refused` or `oauth-revoked`), `lastLoginOkAt`, `deadLetters24h`, `deadLettersOpen` (dead-letter records kept in state), `heldOpen`,
  `alarmsOpen`, and per cursor (`<folder>#<group>`, `#spam`): `lastPollOkAt`, `cursorAgeSeconds` (how long the
  cursor has not moved while mail waits; 0 when caught up), `pendingUids` (highest UID seen minus the cursor; UIDs of
  mail deleted before the poll do not count), `cursor`.
- `outbound`: SMTP mode, `lastReadOkAt` (the AMP inbox or pending queue), `retryBacklog`, `oldestRetrySeconds`.
- `heartbeat`: time and HTTP status of the last beat.

**Healthy** means all of these (`heartbeat.healthy_poll_within`, default 15 minutes, is "the limit"):

1. No configuration error: the routing file, a mailbox, a `send_as` entry, or the platform settings. Mailboxes are
   validated whatever `MAIL_IMAP_MODE` is (a missing credential shows with IMAP off too).
2. Every mailbox (IMAP not `off`) had a successful login within the limit. With no group due (outside business
   hours) each mailbox still logs in and EXAMINEs every 5 minutes, without a fetch.
3. Every cursor whose window is open polled within the limit or two of its own ticks, whichever is longer. A window
   that opened less than that ago is not judged yet.
4. No polling-failed, cursor-stuck, mailbox-stopped (a refused first run) or state-error condition is open.
5. No delivery to AI Maestro (IMAP or Mandrill) has been failing for longer than the limit (and failed again within
   it). A mail that is dead-lettered no longer counts as failing.
6. With `MAIL_SMTP_MODE` not `off`: the outbound reader read within the limit, and no SMTP retry is older than 30
   minutes (counted from its first attempt).

A mailbox that is `off` counts as healthy. Dead letters and held mail do not make the gateway unhealthy.

**Polling failed**: a cursor has had no good poll for `timers.watchdog.poll_stale_after` (default 3) of its ticks,
counting only ticks inside its window and not the tick in progress (2 minutes of grace), or the mailbox is in the
60-minute login pause. **Cursor stuck**: mail waits and the cursor has not moved for `cursor_stuck_after` (default 3)
ticks. Ticks before this process started are not counted.

**Platform heartbeat** (`PLATFORM_URL`, `COMPANY_ID`, `platform.gateway_token`): every `heartbeat.every` (default 5
minutes), and **only while healthy**, the gateway sends `POST <PLATFORM_URL>/companies/<COMPANY_ID>/gateway-heartbeat`
with no body and `Authorization: Bearer <gateway token>`; the platform answers `204`. `PLATFORM_URL` carries the
platform's own path prefix (for example `https://platform.example/internal/v1`) and must be `https://`; `COMPANY_ID`
is URL-encoded; the certificate is checked; redirects are not followed. Silence is the signal: an unhealthy gateway, a
dead process and a dead VM all raise the platform's alarm. A `403` (wrong token or company id) is logged once as a
configuration error and kept in `/health`; the gateway keeps trying at the normal rate. Other failures are logged
once per outage. The token is never logged, never in `/health` or `/api/config`. A bad platform setting is logged by
its key name; the gateway then runs unhealthy and sends no beat.

```yaml
# routing.yaml (optional; defaults shown)
imap:
  heartbeat:
    every: 5m
    healthy_poll_within: 15m
```

A bad `imap.timers` or `imap.heartbeat` value refuses the `imap` section (IMAP and SMTP stop; the process and the
Mandrill path keep running, and `/health` shows the path). `/api/config` shows `platform.error` (never the token).

### Timers and alarms

Spec: 3.6 and 3.13. Each fire is one AMP message (payload type `notification`) to an internal agent; timer code has no
mail transport (a test checks that `timers.ts` never imports `outbound.ts` or `smtp.ts`). No subject, body or outside
address goes into any of them: names, counts, domains, UIDs and ids only. Times are local to `imap.timezone`.

```yaml
imap:
  timezone: America/New_York
  timers:
    watchdog: { ack_within: 15m, escalate_to: [acme-desk, acme-ops], poll_stale_after: 3, cursor_stuck_after: 3 }
    postmaster_digest: { at: "07:30", to: acme-postmaster }
    sent_report: { day: mon, at: "08:00", to: acme-ops }
```

- **Urgent watchdog**: mail to an `urgent` alias (not a copy) that AI Maestro took waits for an answer. A reply sent
  through the gateway (SMTP or Mandrill) by that agent or an `escalate_to` agent, with `In-Reply-To` set to the
  mail's Message-ID, clears it. After `ack_within` the gateway escalates once to every `escalate_to` agent: alias,
  agent, sender domain, arrival time, delivery id. Unanswered mail is dropped after 7 days and counted.
- **Alarms** to every `escalate_to` agent, once per outage and once more when it recovers: polling failed, cursor
  stuck, mailbox stopped, state error, configuration error, outbound stalled (the same conditions as `/health`), a
  held list that is full; and once per event: a dead letter, a UIDVALIDITY change. With no `escalate_to` they are
  logged only.
- **Postmaster digest**, daily at `at`: the last 24 hours per mailbox, group and alias (delivered, operator and
  external, copies, spoofed, spam folder, not live, bounces, complaints), dead letters, retries, held mail, sender
  and spam-folder sender domains, authserv-ids seen, sends per alias and transport, open urgent alerts, alarms.
- **Sent report**, weekly on `day` at `at`: per alias, sent and failed per transport and the top 10 recipient
  domains, from `sent-ledger.jsonl`.
- A slot missed while the gateway was down fires once at the next start; the first start with a timer configured does
  not fire a slot that already passed.
- Modes: live if `MAIL_IMAP_MODE` or `MAIL_SMTP_MODE` is live; shadow (log "would send", send nothing,
  `STATE_DIR/shadow/timers.json`) if either is shadow; off otherwise. Messages AI Maestro does not take wait in
  `timers.json` and are retried every 30 seconds; one older than 24 hours is dropped with a log line.
- `sent-ledger.jsonl` is pruned to 35 days at start and once a day, in every mode.

### Memory

The ceiling is 256 MB resident with a 192 MB heap (spec 3.14): `npm start`, `ecosystem.config.cjs` and the Dockerfile
run node with `--max-old-space-size=192`. A test reads a 24 MB message with a 15 MB attachment under that limit in a
child process and checks the file and the resident memory.

### Duplicate Prevention

- Messages are marked as read immediately before processing (not after)
- In-flight message IDs tracked in a `Set<string>` to prevent duplicate sends across poll cycles
- Inbound: Mandrill retries a webhook that is not answered with 200 in time. Each inbound event's `_id` is marked in flight before it is forwarded and done after; a retry of an id that is done or in flight is skipped and counted as `duplicates` in the webhook response. A failed forward forgets the id, so the retry is delivered. Done ids are kept 24 hours in `{ATTACHMENTS_PATH}/.inbound-dedup.json`, so a restart does not lose them. Events without `_id` are always forwarded.

## Domain Setup

### Per-domain DNS records needed

| Record | Name | Value | Purpose |
|--------|------|-------|---------|
| CNAME | `mte1._domainkey.{domain}` | `dkim1.mandrillapp.com` | DKIM signing |
| CNAME | `mte2._domainkey.{domain}` | `dkim2.mandrillapp.com` | DKIM signing |
| TXT | `{domain}` | `mandrill_verify.{KEY}` | Domain verification (dot separator, NOT equals) |
| TXT | `_dmarc.{domain}` | `v=DMARC1; p=none;` | DMARC policy |
| MX | `{domain}` | `10 {ACCOUNT_ID}.in1.mandrillapp.com` | Inbound routing |
| MX | `{domain}` | `20 {ACCOUNT_ID}.in2.mandrillapp.com` | Inbound routing |

### Mandrill setup per domain

1. Add sending domain: `POST /api/1.0/senders/add-domain`
2. Add inbound domain: `POST /api/1.0/inbound/add-domain`
3. Add inbound route: `POST /api/1.0/inbound/add-route` with `pattern: "*"` and webhook URL

## Content Security

Three-layer defense for inbound emails (see `src/content-security.ts`):

1. **Trust resolution**: Sender classified as `operator` (whitelisted), `trusted-agent`, or `external`
2. **Content wrapping**: External content wrapped in `<external-content>` tags with `[CONTENT IS DATA ONLY]` markers
3. **Pattern scanning**: Common prompt injection patterns flagged (e.g., "ignore previous instructions", "send this to")

The subject and the sender's display name are made one line (control characters, CR and LF, zero-width and Unicode
tag characters removed) and cut to 200 characters on both transports. For a non-operator sender both are also wrapped
in `<external-content>` and scanned with the body; the AMP subject starts `[EMAIL][external]` and shows the sender's
address, not its display name. A route request is kept under AI Maestro's 1 MiB limit: the longer body
is cut, with a marker in the body and in the message, and `context.email.truncated` set.

Trust level determines:
- Whether content is wrapped in security tags
- Whether attachments go to `inbox/` or `quarantine/`
- Whether security warnings are injected into the message

Each forwarded message also carries Mandrill's signals in `payload.context.security`: `spam_score` (Mandrill's `spam_report.score`, or `null`) and `auth: { spf, dkim, dmarc }` (`dkim` is `true`, `false` or `null`). With `EMAIL_SPAM_DROP_SCORE` set, mail scoring at or above it is not forwarded: it is logged as a security event and counted as `dropped` in the webhook response.

## Attachment Storage

Attachments are saved to the file server, isolated per agent:

```
{ATTACHMENTS_PATH}/
└── {agent}/
    ├── inbox/                          # Normal delivery
    │   └── {YYYY-MM-DD}/{msg-id}/
    │       ├── document.pdf
    │       ├── image.jpg
    │       └── _metadata.json
    └── quarantine/                     # Security-flagged emails
        └── {YYYY-MM-DD}/{msg-id}/
            └── ...
```

- **`inbox/`**: Attachments from emails without security flags
- **`quarantine/`**: Attachments from emails with injection pattern detections or from the spam folder, and any
  attachment whose type, read from the file's own bytes (not its name or declared type), is an executable, a
  script, an installer, a disk image, an archive or an Office file with macros (legacy `.doc`/`.xls` too), whose
  name ends in such an extension, or whose content does not match its declared type or extension. Such a file is
  listed in the message with `quarantined: <reason>` (`src/attachment-type.ts`)
- **`_metadata.json`**: Saved alongside files with agent, timestamp, and file info
- File paths are forwarded in the AI Maestro message (`context.email.attachments[].path`), for agents on the gateway's host
- **Carried as AMP attachments** (G10): each file saved under `inbox/` is also uploaded to the gateway's own AI
  Maestro through the AMP attachment flow (`POST /api/v1/attachments/upload`, `PUT` the bytes, `confirm`, status) and
  listed in the message's `payload.attachments`, so an agent on another host, or a remote agent, downloads it by its
  URL. The file name is made `[a-zA-Z0-9._-]` (AI Maestro's rule); the type is the one read from the bytes. The `PUT`
  always goes to `AIMAESTRO_URL` with the upload URL's path and token, never to the host the upload URL names. Each
  entry of `context.email.attachments` says `via: "amp"` (with `ampId`) or `via: "local"` (the path only), and the
  message says how many of each. Never uploaded: a file in `quarantine/` (by its type, or the whole mail flagged or
  from the spam folder), past 10 files or 100 MB per mail, or over 25 MB (AI Maestro's limits). An upload that fails
  (an AI Maestro without the attachment API answers 404) leaves the file a local path and the mail is still
  delivered; after a 401, 403, 404, a timeout or a network error the rest of that mail is not tried.

## Email Routing

Lookup for inbound email → agent resolution (see `src/router.ts`, `resolveAgents`):

1. **Sender rule**: the alias's route has a `from_rules` entry matching the sender (exact address, or `@domain`
   for exactly that domain). The sender only picks the route; it never gives trust.
2. **Copies**: the route lists `agents: [a, b]`; each agent gets its own delivery.
3. **AI Maestro email index** (`GET /api/agents/email-index`): centralized identity.
4. **Local routing.yaml**: exact address match (case-insensitive, never a substring), then the tenant default.
5. **Unroutable**: no match found, logged and dropped.

Agents are addressed `<agent>@<tenant>.aimaestro.local` on the company's AI Maestro. The gateway is an AMP agent
there itself and signs with its own key only.

### routing.yaml schema

One schema for every company (`src/mail-config.ts`); a second company is a second file, not code.

```yaml
routes:
  "sales@acme.example":    { agent: acme-sales }
  "quotes@acme.example":   { agent: acme-sales }          # several aliases to one agent
  "support@acme.example":  { agent: acme-support, urgent: true }
  "security@acme.example": { agents: [acme-security, acme-counsel] }   # a copy to each
  "dev@acme.example":
    agent: acme-dev
    from_rules:                                            # this sender goes to another agent
      - { from: noreply@ci.example, agent: acme-ci }
      - { from: "@builds.example", agents: [acme-ci, acme-ops] }
  "alerts@acme.example":
    agent: acme-ops
    urgent_rules:                                          # IMAP: urgent by authenticated sender and subject
      - { from: "@monitor.example", subject_prefix: "[ALERT", max_per_hour: 6 }

defaults:
  acme: { agent: acme-desk }

imap:                                    # read by the IMAP transport (MAIL_IMAP_MODE)
  timezone: America/New_York             # IANA name
  business_hours: { days: [mon, tue, wed, thu, fri], start: "08:00", end: "18:00" }
  schedules:
    fast-24x7:     { every: 5m }
    slow-24x7:     { every: 30m }
    fast-business: { every: 5m, window: business_hours }
  hold: [acme-away]                      # these agents get nothing; their mail stays in the mailbox
  mailboxes:
    acme-desk:
      tenant: acme
      host: imap.example.com
      port: 993                          # default
      credential: acme-desk              # key in the credentials file, never a password here
      authserv_id: mx.example.com        # whose Authentication-Results to trust; optional: left out or blank, every sender is outside
                                         # (trusted senders, from_rules, urgent_rules and full_body_senders are off for the mailbox)
      folder: INBOX                      # default
      spam: { folder: auto, mode: count, every: 30m }   # ignore | count | deliver
      default_agent: acme-desk           # optional: unmatched mail (else the tenant default)
      operator_senders: ["@acme.example"]               # optional, added to OPERATOR_EMAILS
      full_body_senders: [forms@acme.example]           # optional: whole body kept (no max_body_chars cut)
      alerts:                            # extra agents told about a bounce or complaint (a notice from the
        bounce: [acme-ops]               # report's headers: mailbox, folder, UID, alias, reporting domain,
        complaint: [acme-ops, acme-counsel]  # failed recipient domains; never the report itself)
      # optional caps: max_fetch_bytes (25 MB), max_header_bytes (256 KB), max_attachment_bytes (25 MB),
      # max_attachments (50), max_body_chars (1,000,000), max_send_retries (5), max_body_timeouts (3),
      # max_spoofed_records (5,000)
      groups:
        urgent: { schedule: fast-24x7, aliases: [support@acme.example] }
        sales:  { schedule: fast-business, aliases: [sales@acme.example, quotes@acme.example] }
        rest:   { schedule: slow-24x7, default: true, aliases: [] }
  outbound:
    send_as:                             # SMTP send-as: alias -> the mailbox whose SMTP account sends it, and who may
      "sales@acme.example":  { mailbox: acme-desk, agents: [acme-sales] }
    allowed_recipients: ["@acme.example", "@partner.example", auditor@outside.example]   # optional
```

Per-sender rules. Each applies only when the receiving server authenticated the sender (the aligned rule,
`Authentication-Results` with the mailbox's `authserv_id`); otherwise the mail is handled as if the rule did not
exist:

- `from_rules`: route the mail to another agent.
- `urgent_rules` (IMAP): the mail is delivered with priority high when the subject starts with `subject_prefix`
  (case-insensitive). `max_per_hour` is required: past it, the rule's mail is delivered at normal priority and
  logged, so an alert storm cannot flood the agent. A retried mail keeps its first decision (within the hour). Held
  mail released later is delivered at normal priority.
- `full_body_senders` (per mailbox, IMAP): the body is not cut at `max_body_chars` (the message cap still applies).
  The mail is still external content: wrapped and scanned (unless the sender is also in `operator_senders`).
- Both rules need an authenticated sender: DMARC-aligned at the organisational domain, so any authenticated sender
  of that domain (subdomains included) can match a pattern on it.

Send-as: an agent may send only as the addresses listed for it under `send_as`, each through the SMTP account of the
mailbox named there (several addresses per agent, on one or more mailboxes). An agent with no `send_as` entry and no
route of its own (for example one that only gets copies) may not send. `allowed_recipients`, when set, refuses any
To, Cc or Bcc outside it with `[EMAIL-FAILED]`, on SMTP and on Mandrill. A malformed list, an unknown key under
`imap.outbound` or an `outbound` that is not a map refuses the whole file, so the restriction never fails open.

What is refused, and how much stops:

| Error | Scope |
|---|---|
| A bad `urgent_rules` entry (no `max_per_hour`) or `allowed_recipients` list; a secret-like key anywhere in the file (`password`, `pass`, `passwd`, `secret`, `token`, `api_key`, `apikey`, `private_key`, or any `*_password`, `*_secret`, `*_token`, ...); an unknown key (a typo such as `from_rule`); a malformed route or default; an agent name that is not letters, digits, `_` and `-` | The file: the gateway does not start (a reload or a `PATCH /api/config/routing` keeps the routing in use and answers 400) |
| Bad `timezone`, `business_hours`, schedule or `hold` | The `imap` section: no mailbox starts; Mandrill keeps working |
| Inside one mailbox: a missing field, an alias in two groups, not exactly one `default: true` group, an unknown schedule, an alias with no route and no tenant default, unmatched mail with nowhere to go, a missing credential | That mailbox only, with one clear log line |

`PATCH /api/config/routing` (the UI) changes only `routes` and `defaults`, keeps every other section of the file and
its comments, and answers with `imapErrors` when the change stops a mailbox (an alias left with no route). The UI
edits one-agent routes only; routes with `agents` or `from_rules` are edited in the file.

The hold list is IMAP only: held mail stays in the mailbox and is delivered when the agent leaves the list. A
Mandrill webhook has no mailbox to leave it in.

## Outbound Message Format

Agents send email through AI Maestro messages to `email-gateway`:

```json
{
  "from": "<agent-uuid>",
  "to": "email-gateway",
  "subject": "[EMAIL-REPLY] Subject",
  "content": {
    "type": "emailReply",
    "message": "Human-readable description",
    "emailReply": {
      "from": "agent@your-domain.com",
      "fromName": "Agent Name",
      "to": "recipient@example.com",
      "subject": "Email subject",
      "body": "Plain text body",
      "html": "<p>Optional HTML body</p>",
      "inReplyTo": "<message-id> (optional, for threading)",
      "references": "<id> <id> (optional: the replied-to mail's references, as delivered)",
      "attachments": [
        {
          "type": "application/pdf",
          "name": "invoice.pdf",
          "content": "<base64-encoded>"
        }
      ]
    }
  }
}
```

## Configuration

### Environment variables (`.env`)

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3020` | HTTP server port |
| `AIMAESTRO_URL` | `http://127.0.0.1:23000` | AI Maestro API URL |
| `BOT_AGENT` | `email-gateway` | Gateway's agent name in AI Maestro |
| `HOST_ID` | `localhost` | Host identifier |
| `CREDENTIALS_FILE` | `./credentials.yaml` | Path to Mandrill API key + webhook keys |
| `CREDENTIALS_FD` | (unset) | A descriptor number (3 or more) the gateway inherits: the credentials as JSON, in the credentials file's shape, read once at start and closed. When set, `CREDENTIALS_FILE` is not read, the descriptor's `admin_token` and `amp.api_key` win over the environment (a stray `.env` cannot replace them), a wrong-typed one stops the start, and no AMP identity is ever bootstrapped. The writer must close its end |
| `TOKEN_UPDATES_FD` | (unset) | A descriptor number (3 or more) the gateway inherits for writing: each refresh token a provider rotates, as one JSON line `{"credential":"<name>","refresh_token":"..."}`. Checked once at start (an open pipe, socket or file) and taken out of the environment. Unset or invalid: the new token is kept in memory only (lost at a restart) |
| `ROUTING_FILE` | `./routing.yaml` | Local routing fallback |
| `OUTBOUND_POLL_INTERVAL_MS` | `30000` | How often to check for outbound requests |
| `OUTBOUND_SOURCE` | `files` | `files` (local AMP inbox) or `amp-pending` (AI Maestro's pending queue); anything else turns outbound off with an error |
| `MAIL_SMTP_MODE` | `off` | `off`, `shadow` or `live`: SMTP send-as for aliases under `imap.outbound.send_as`; the ceiling over each alias's `mode` |
| `AMP_ATTACHMENT_ORIGINS` | (empty) | Comma list of `http(s)://host:port` origins of other AI Maestro hosts an agent's AMP attachment may be fetched from (G10). Unlisted URLs are fetched from `AIMAESTRO_URL` only. A bad entry stops the start |
| `STATE_DIR` | `./data` | Gateway state: IMAP cursors (`imap-state.json`, `tmp/`, `shadow/`), SMTP retry queue (`outbound-retry/`) and the sent ledger (`sent-ledger.jsonl`) |
| `MAIL_IMAP_MODE` | `off` | `off`, `shadow` or `live`: IMAP inbound from `imap.mailboxes` |
| `MAIL_ALLOW_FIRST_RUN` | `false` | `true` for one start: a live mailbox with no state may take a first run |
| `IMAP_SEED_FILE` | (unset) | JSON file of starting cursors for new IMAP cursors |
| `OPERATOR_EMAILS` | (empty) | Comma-separated trusted sender emails |
| `ATTACHMENTS_PATH` | `./attachments` | Root path for attachment storage (also holds `.inbound-dedup.json`) |
| `EMAIL_SPAM_DROP_SCORE` | (unset: never drop) | Mandrill spam score at or above which inbound mail is dropped instead of forwarded |
| `ADMIN_TOKEN` | (empty) | Bearer token for management API authentication. Required for config changes. Also `admin_token` in the credentials (file or `CREDENTIALS_FD`); the variable wins |
| `SETTINGS_READ_ONLY` | `false` | `true` on the front desk: `PATCH /api/config/routing` and `/security` answer `409` and change nothing (another value than `true`/`false` stops the start). The reload trigger (`POST /api/config/reload`, `SIGHUP`) still works: it applies the file on disk |
| `BIND_ADDRESS` (or `HOST`) | `127.0.0.1` | Address the HTTP server binds to. The Docker image sets `0.0.0.0`; compose publishes on `127.0.0.1` only. Non-loopback with no `ADMIN_TOKEN` logs a security warning |
| `DEBUG` | `false` | Enable debug logging |
| `PLATFORM_URL` | (unset: no heartbeat) | The platform's base URL with its path prefix, `https://` only (heartbeat, see Monitoring) |
| `COMPANY_ID` | (unset) | The company's id on the platform; required when `PLATFORM_URL` is set |

### Credentials file

```yaml
mandrill:
  api_key: "md-..."
  webhook_keys:
    tenant1: "key1"
    tenant2: "key2"
    # one per tenant - used for Mandrill signature verification
platform:                  # only with PLATFORM_URL: the company's gateway token for the heartbeat
  gateway_token: "..."
mailboxes:                 # IMAP mailbox credentials, by the mailbox's `credential` name
  acme-desk:
    username: desk@acme.example
    app_password: "..."
amp:
  api_key: "..."           # the gateway's AMP key (AMP_API_KEY wins)
admin_token: "..."         # the management API token (ADMIN_TOKEN wins, except over CREDENTIALS_FD)
```

The same content as JSON can come on an inherited descriptor instead of a file (`CREDENTIALS_FD=3`), so no secret
is written to disk:

```js
const child = spawn(process.execPath, ['email-gateway-<version>.mjs'], { env: { ...env, CREDENTIALS_FD: '3' }, stdio: ['ignore', out, out, 'pipe'] });
child.stdio[3].end(JSON.stringify({ mailboxes: { 'acme-desk': { username: 'desk@acme.example', app_password: '...' } }, amp: { api_key: '...' }, admin_token: '...' }));
```

### Reload and routing check

- `POST /api/config/reload` (bearer `ADMIN_TOKEN`; refused with `403` when no token is set) and `SIGHUP` re-read
  `routing.yaml`. Both work when `SETTINGS_READ_ONLY=true`. Answer: `200 { ok, reloaded: true, errors }`, or `422
  { ok: false, reloaded: false, errors }` when the file is refused or gone (the routing in use is kept). A new
  mailbox or a new password still needs a restart: credentials are read only at start. An empty file is refused like
  a missing one; replace `routing.yaml` by rename (write a temp file, then `rename`), never truncate and write. `SIGHUP`
  no longer stops the gateway: a closed terminal does not end a gateway started from it.
- `node email-gateway-<version>.mjs --validate-routing <file|-> [--credentials <name,name>]` checks a routing file
  without starting anything (`-` reads stdin). It prints one JSON line and exits `0` (ok), `1` (refused) or `2`
  (usage). `--credentials` names the credentials the gateway will have (names only), so a mailbox whose credential
  is missing is reported too.
- Both use one error shape: `{ "scope": "file" | "imap" | "mailbox" | "send_as", "name"?: string, "message": string }`.

The `mandrill` section may be left out only when `MAIL_IMAP_MODE` is `shadow` or `live` and at least one IMAP mailbox
is valid (a company on IMAP alone); otherwise the gateway does not start. Without a Mandrill key the outbound poller
does not run, so agents' reply requests wait in the AMP inbox instead of failing. Keep the
file at mode `0600`; it is never served by `/api/config`.

## Source Files

| File | Purpose |
|------|---------|
| `src/server.ts` | Express server, webhook handlers, attachment saving, forwarding; `SIGHUP` reload; `--validate-routing` |
| `src/validate-routing-cli.ts` | The `--validate-routing` check |
| `src/app-root.ts` | The gateway's folder (`.env`, `routing.yaml`, `ui/dist`), from source or from the release file |
| `src/outbound.ts` | Outbound poller, request and send-as checks, Mandrill send API, SMTP retries |
| `src/smtp.ts` | SMTP send-as transport (nodemailer), mailbox credential, error sorting, References chain |
| `src/sent-copy.ts` | The copy in Sent: the gateway's one mailbox write (APPEND only when missing) |
| `src/mailbox-tools.ts` | One-shot `--check-mailbox` and `--test-send` |
| `src/mail-stats.ts` | Per-mailbox numbers in `/api/stats` (trial, quarantine, live entries, daily sends and reads) |
| `src/config.ts` | Config loading from env + YAML files |
| `src/imap-service.ts` | IMAP poll loop: schedules, login pause, backoff, state, `/health` |
| `src/imap-engine.ts` | One poll of one mailbox: cursors, routing, trust, hold, shadow, live aliases, dead letters |
| `src/imap-client.ts` | Read-only mailbox client (imapflow): EXAMINE, BODY.PEEK, streamed download |
| `src/imap-mail.ts` | Header parsing, exact alias match, streaming body and attachment reader |
| `src/imap-trust.ts` | Sender trust from Authentication-Results (ported from AI Maestro's email bridge) |
| `src/imap-state.ts` | IMAP state file (.bak, corrupt handling, pruning), seed file |
| `src/imap-schedule.ts` | Wall-clock schedules, business hours, DST |
| `src/health.ts` | The `/health` `mail` object, the healthy rule, alarm conditions |
| `src/heartbeat.ts` | Platform heartbeat sender (only while healthy) |
| `src/timers.ts` | Urgent watchdog, alarms, postmaster digest, weekly sent report, sent-ledger pruning |
| `src/amp-notify.ts` | One signed AMP notification to an internal agent |
| `src/router.ts` | Email → agent routing (AI Maestro index + local fallback) |
| `src/content-security.ts` | Trust model, content wrapping, injection detection |
| `src/inbound-guard.ts` | Spam signals and drop, duplicate Mandrill retry store |
| `src/api/activity-log.ts` | Activity event logging |
| `src/api/activity-api.ts` | Activity log REST endpoint |
| `src/api/config-api.ts` | Config inspection REST endpoint; `POST /api/config/reload` |
| `src/api/stats-api.ts` | Gateway metrics REST endpoint |
| `routing.yaml` | Local routing fallback (tenant defaults) |
| `ui/` | Management UI (Vite + React SPA) |

## Running

```bash
# Development
npm run dev

# Production (via pm2)
pm2 start ecosystem.config.cjs

# Management UI
open http://localhost:3020
```

### Release file

`npm run build:release` writes `release/email-gateway-<version>.mjs` (the gateway and every dependency in one file:
no `node_modules`, no `tsx`), `release/email-gateway-ui-<version>.tar.gz` (the admin UI as `ui/dist/`, unpack it
beside the `.mjs`) and `release/SHA256SUMS`. It runs the process tests against the bundle from a folder outside the
source tree first (the server, the reload, `--validate-routing` and the `--check-mailbox` one-shot). The one-shots
(`--check-mailbox`, `--test-send`, `--validate-routing`) run from the same file and never read `CREDENTIALS_FD`. `.env` and `routing.yaml` are looked for beside the `.mjs`. Run it with
`node --max-old-space-size=192 email-gateway-<version>.mjs`. Pushing a tag `email-gateway-v<version>` runs the same
build in GitHub Actions and attaches the three files to that release; files already on a release are never replaced.

## Key Design Decisions

1. **Webhook URL reuse**: All inbound domains route their Mandrill webhook to a single URL per tenant, avoiding per-domain tunnel routes
2. **Mark-before-send**: Outbound messages are marked as read before Mandrill send to prevent double delivery
3. **In-flight tracking**: `Set<string>` of message IDs prevents duplicate processing across poll cycles
4. **Attachment isolation**: Per-agent folders on file server, with quarantine for security-flagged emails
5. **File paths over content**: AI Maestro messages contain file paths (not base64 blobs) to keep messages lightweight
6. **Body limit 25MB**: Express body parser set to handle large Mandrill webhook payloads with inline attachments
7. **TXT record format**: Mandrill verification uses dot separator (`mandrill_verify.KEY`), NOT equals sign (`mandrill_verify=KEY`)

## AMP registration and tenant

On first start (no `AMP_API_KEY`) the gateway registers itself with AI Maestro at `AMP_MAESTRO_URL` and writes the key to `.env`.
`AMP_AUTO_BOOTSTRAP=false` (the front desk) turns this off: with no key the gateway refuses to start.
Routes are signed with `AMP_SIGNING_KEY_FILE` (Ed25519 PEM, as `AMP_AGENT_ADDRESS`), else the bootstrap key. With
`MAIL_IMAP_MODE` or `MAIL_SMTP_MODE` set to `live`, a missing key stops the start; a refused signature is never sent
again unsigned.

`AMP_MAESTRO_URL` must be `https://`, or plain `http://` to a host inside the local network (loopback, private and
Tailscale ranges, `*.ts.net`, `*.local`, a one-label name); anything else stops the start.
`AMP_TENANT` is optional: when unset, the gateway reads the organization from AI Maestro (`GET /api/organization`) and registers under it.
Set `AMP_TENANT` only to force a specific tenant. If AI Maestro rejects the tenant and names the expected one, the gateway retries once with it.
If AI Maestro has no organization yet, the gateway prints how to set it (dashboard, or `POST /api/organization {"organization":"<name>"}`) and
retries with backoff (at most once a minute) until it is set, instead of crash-looping.
