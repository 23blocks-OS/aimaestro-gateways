# Email gateway: IMAP inbound, SMTP send-as outbound, timers

**Status:** Proposed (spec only, no code yet)
**Created:** 2026-12-13
**Related:** [F001 — Better authentication for every gateway](../../backlog/F001-gateway-authentication.md)

## 1. Summary

A company's always-on mail work moves into this email gateway, running on the company's always-awake
**front desk**. The company's agents sleep. The gateway watches the mailbox and wakes an agent only when mail
for it arrives (it sends one AMP message; AI Maestro's wake hook, a separate spec, does the waking).

This spec adds three things to the existing email gateway. It is not a new gateway.

1. **IMAP** as a second inbound transport beside the Mandrill webhook.
2. **SMTP** as a second outbound transport beside Mandrill, sending as the company's aliases.
3. **Timers**: a watchdog, a daily postmaster digest and a weekly sent report, each one AMP message to an agent.

It starts in a read-only **shadow** mode for one day before it goes live.

Example used in this document: the company **Acme** has one Google Workspace mailbox,
`desk@acme.example`, with 18 aliases (`sales@`, `support@`, `billing@`, `jobs@`, ...). Each alias belongs to one
agent.

### Out of scope

- Waking the agent and holding or retrying delivery to a sleeping company machine: the front desk's delivery
  wrapper and AI Maestro's wake hook (separate specs). This gateway sends the AMP message as it does today.
- OAuth for Google mail, mutual TLS to AI Maestro, an outbound approval policy: F001.
- IMAP IDLE (push). Polling first; see open questions.

## 2. What exists today (read from `main`)

| Fact | Where |
|---|---|
| Inbound: Mandrill POSTs to `/inbound`; signature checked per tenant; spam drop; `_id` dedupe kept 24 h in `{ATTACHMENTS_PATH}/.inbound-dedup.json` | `server.ts`, `inbound-guard.ts` |
| Routing: AI Maestro email index first, then `routing.yaml` `routes` (exact address) and `defaults` (per tenant); a route is only `{ agent }` | `router.ts`, `config.ts` |
| Content security: operator trust needs the address on `OPERATOR_EMAILS` **and** SPF pass **and** DKIM valid; others wrapped in `<external-content>`; injection scan | `content-security.ts` |
| Attachments saved per agent under `inbox/` or `quarantine/` (quarantine when the scan flags something); paths, not content, go in the AMP message | `server.ts` `saveAttachments` |
| Delivery: one signed `POST /api/v1/route` per mail, payload `type: notification` with `context.channel`, `context.email`, `context.security` | `server.ts` `forwardToAgent`, `amp-sign.ts` |
| Outbound: polls the gateway's AMP inbox every 30 s for `emailReply`; sends through Mandrill; answers `[EMAIL-SENT]` or `[EMAIL-FAILED]`. The request file is deleted after processing, also when the send threw (no `[EMAIL-FAILED]` then). `from` is not checked | `outbound.ts` |
| Secrets: `credentials.yaml` (`CREDENTIALS_FILE`), Mandrill section required at start | `config.ts` |
| Tests: `node --test` with `tsx` (not vitest) | `package.json` |

The IMAP logic to port lives in AI Maestro's `tools/email-bridge` (`src/imap-client.ts`, `engine.ts`,
`state.ts`, `trust.ts`, and its trust-split spec). It already does: read-only mailbox (EXAMINE, nothing set
`\Seen`), UIDVALIDITY + UID cursor, Message-ID dedupe, retry instead of loss with a dead-letter limit, first run
announces nothing old, trust from the receiving server's `Authentication-Results` only, an operator allowlist, and
a "spoofed" class for an allowlisted sender that failed authentication.

## 3. Design

### 3.1 One inbound shape, two transports

Both transports produce one internal record, and everything after it is shared:

```
InboundEmail {
  transport: 'mandrill' | 'imap'
  tenant, mailbox?, folder?, uid?          // imap fields only for imap
  alias                                    // the address it was routed by
  from, fromName, to[], cc[], subject
  messageId, inReplyTo, references
  textBody, htmlBody
  attachments: { name, type, content(Buffer) }[]
  auth: { spf, dkim, dmarc, via?, authservId? }
  trust: 'operator' | 'external' | 'spoofed'
  spamScore: number | null                 // Mandrill only
}
```

`forwardToAgent` is changed to take an `InboundEmail` instead of a Mandrill `msg`. Content security
(`sanitizeEmail`, the injection scan), attachment storage (`saveAttachments`, inbox or quarantine) and the AMP
payload are built once for both. The payload stays as it is today, plus:

- `context.channel.transport`: `"imap"` or `"mandrill"`.
- `context.email.alias`, and for IMAP `context.email.mailbox` and `context.email.uid`, so the agent can read the
  original with its mailbox tool.
- `context.email.deliveryId`: a gateway id for this delivery, used by the acknowledgement (3.6).

Fields that are unknown are omitted, as `signRoute` already does.

### 3.2 IMAP polling

- One TLS connection per poll tick (certificate checked), mailbox opened with **EXAMINE** (read-only). Fetch with
  `BODY.PEEK[...]` only. The gateway never stores flags, moves, deletes or marks mail as read.
- Headers first (`BODY.PEEK[HEADER]` + size + structure) for every new UID. The full message
  (`BODY.PEEK[]`) is fetched only for mail that will be delivered (not spoofed, not ignored spam), and only up to
  `max_fetch_bytes` (default 25 MB, the same as the webhook body limit). Above the limit: deliver headers only and
  say so in the message.
- **Poll groups.** Aliases are grouped; each group has a schedule (3.3) and **its own cursor** on the folder:
  `{ uidValidity, lastUid, retries }`. When a group is due it fetches headers for UIDs above its cursor, keeps the
  mail addressed to its aliases, delivers those, and moves its cursor. Mail for other groups is left for them.
  One group is the **default group**: it takes mail that matches no alias (for example a Bcc), and is the catch-all.
- All due groups of one mailbox are polled on the same connection, one after another. No concurrent logins to one
  mailbox.
- Rules carried over from the bridge, per group cursor:
  - **First run** (no cursor): set `lastUid` to the highest UID and announce nothing.
  - **UIDVALIDITY changed**: log it loudly, move the cursor to the highest UID, no replay; the Message-ID dedupe
    still holds.
  - **Dedupe**: a delivery key `(Message-ID, agent)` is kept 30 days (at most 5,000 keys per mailbox). A mail
    addressed to two aliases of two agents goes to both; the same mail never goes twice to one agent.
  - **Retry instead of loss**: a failed AMP delivery stops that group's batch at the failed mail; the cursor stays
    below it; the next poll retries. After `max_send_retries` (default 5) the mail is dead-lettered (one log line
    with UID and Message-ID, counted in the postmaster digest) and the cursor moves on.
  - The state is saved after every mail, so a crash neither repeats nor loses one.
- **Login failures**: after 3 failed logins in a row the mailbox stops polling for 60 minutes (to avoid the
  provider locking the account) and the watchdog alarms (3.6). Network errors back off 1, 2, 5, 10 minutes.

### 3.3 Schedules and time zone

Schedules are named and reused by groups:

```yaml
imap:
  timezone: America/New_York        # IANA name; DST handled with Intl, no new dependency
  business_hours:
    days: [mon, tue, wed, thu, fri]
    start: "08:00"
    end: "18:00"
  schedules:
    fast-24x7:      { every: 5m }
    slow-24x7:      { every: 30m }
    fast-business:  { every: 5m,  window: business_hours }
    slow-business:  { every: 30m, window: business_hours }
```

- `every` is a duration (`m` or `h`), at least `1m`.
- `window: business_hours` polls only inside the window. Outside it the group does not poll; the first poll after
  the window opens catches up from the cursor, so nothing is lost, only delayed.
- Ticks are aligned to the wall clock in `timezone` (a 30-minute group polls at :00 and :30), so a restart does not
  shift them. A tick missed while the gateway was down is run once at start, not once per missed tick.

### 3.4 Routing: `routing.yaml` extended

Today's `routes` and `defaults` keep their meaning and keep working for Mandrill. New, optional fields:

```yaml
routes:
  "sales@acme.example":
    agent: acme-sales
  "support@acme.example":
    agent: acme-support
    urgent: true                    # deliveries are high priority and watched (3.6)
  "billing@acme.example":
    agent: acme-finance
  # ... one entry per alias, 18 in this example

defaults:
  acme:
    agent: acme-desk

imap:
  timezone: America/New_York
  business_hours: { days: [mon, tue, wed, thu, fri], start: "08:00", end: "18:00" }
  schedules:
    fast-24x7:     { every: 5m }
    slow-24x7:     { every: 30m }
    fast-business: { every: 5m,  window: business_hours }
    slow-business: { every: 30m, window: business_hours }

  mailboxes:
    acme-desk:                      # a name; used in state, logs and the credentials file
      tenant: acme
      host: imap.gmail.com
      port: 993
      credential: acme-desk         # a key in the credentials file (3.9), never a password here
      authserv_id: mx.google.com    # whose Authentication-Results to trust (3.5)
      folder: INBOX
      spam:
        folder: auto                # auto = the folder with the \Junk special-use flag
        mode: count                 # ignore | count | deliver (3.4.1)
        every: 30m
      groups:
        urgent:
          schedule: fast-24x7
          aliases: [support@acme.example]
        sales:
          schedule: fast-business
          aliases: [sales@acme.example, quotes@acme.example]
        back-office:
          schedule: slow-business
          aliases: [billing@acme.example, jobs@acme.example]
        everything-else:
          schedule: slow-24x7
          default: true             # exactly one group per mailbox
          aliases: []               # aliases with no group of their own may be listed or left out

  outbound:
    send_as:                        # SMTP transport, one entry per alias (3.7)
      "sales@acme.example":   { mailbox: acme-desk, agents: [acme-sales] }
      "support@acme.example": { mailbox: acme-desk, agents: [acme-support] }

  timers:                           # 3.6
    watchdog:
      ack_within: 15m
      escalate_to: [acme-desk, acme-ops]
      poll_stale_after: 3           # alarm when a group missed 3 of its own ticks
    postmaster_digest:
      at: "07:30"
      to: acme-postmaster
    sent_report:
      day: mon
      at: "08:00"
      to: acme-ops
```

Rules:

- An alias appears in at most one group of a mailbox. The loader refuses a file with an alias in two groups, a
  mailbox with no default group or two, an unknown schedule, or an alias in a group with no route and no tenant
  default.
- The agent for an alias comes from the same lookup as today (`router.ts`): AI Maestro's email index first, then
  `routes`, then the tenant's `defaults`.
- **Which alias a mail was sent to.** Read from the headers, in this order: `To`, then `Cc`, then
  `Delivered-To` / `X-Original-To`. Every configured alias of the mailbox found there counts. None found: the
  default group, routed to the tenant default. These headers are written by the sender, so they choose the route,
  never the trust (3.5). A mail Bcc'd to one alias with another alias in `To` goes to the `To` alias; see open
  question 1 for a provider-side alternative.
- The file is still reloaded by `reloadRouting`; groups and schedules take effect at the next tick. A change of
  `folder` or `host` resets that mailbox's cursors with the first-run rule.
- **No secrets in this file.** The loader refuses to start if any key under `imap` is named `password`,
  `app_password`, `secret` or `token`.

#### 3.4.1 Spam folder

The spam folder has its own cursor and schedule. `mode`:

- `ignore`: never opened.
- `count` (default): headers only; counted per alias and sender domain in the postmaster digest. No subject, no
  body, nothing delivered.
- `deliver`: routed like the inbox, but trust is forced to `external`, attachments go to `quarantine/`, and
  `context.security.spam_folder: true` is set.

### 3.5 Sender trust

Ported from the bridge's `trust.ts`, unchanged in its rules:

- Authentication is read only from the **topmost** `Authentication-Results` header whose authserv-id equals the
  mailbox's `authserv_id` (for Google Workspace, `mx.google.com`). Every other such header, `Received-SPF`,
  `ARC-*` and `X-*` count for nothing. The gateway never runs SPF or DKIM itself.
- Passed means `dmarc=pass`, or `dkim=pass` with `header.d` aligned to the From domain, or `spf=pass` with
  `smtp.mailfrom` aligned, alignment by organisational domain (Public Suffix List, `tldts`).
- The operator allowlist is today's `OPERATOR_EMAILS` (exact address, or `@domain` for exactly that domain), plus
  an optional per-mailbox `operator_senders` list.

| Class | Rule | What happens |
|---|---|---|
| operator | on the allowlist and authenticated | delivered unwrapped, like Mandrill operator mail today |
| external | not on the allowlist | delivered wrapped in `<external-content>`, scanned, attachments by scan result |
| spoofed | on the allowlist but not authenticated | **quarantined**: not delivered to the routed agent. Attachments, if fetched at all, go to `quarantine/`. A record (UID, Message-ID, alias, sender domain, reason) is kept in state and counted in the postmaster digest. Nothing the sender wrote is put in any message |

The Mandrill path keeps its own check (SPF pass and DKIM valid, from Mandrill's fields) in this change; making the
two the same is open question 6.

### 3.6 Timers

Timers live in the gateway. Each fire sends **one AMP message** to an internal agent (which wakes it). A timer
**never sends mail**, and never to an outside person: timer code has no access to the SMTP or Mandrill transport.
Timer clocks are in state (3.8); a slot missed while the gateway was down fires once at start.

**Watchdog: unacknowledged urgent mail.**
- A delivery for an alias with `urgent: true` is sent with AMP priority `high` and recorded as a pending ack:
  `{ deliveryId, messageId, alias, agent, deliveredAt }`.
- It is acknowledged when the agent either sends the gateway an `emailReply` with `inReplyTo` equal to that
  Message-ID, or sends the gateway an AMP message with `payload.type: "emailAck"` and
  `payload.context.emailAck.deliveryIds: [...]` (same convention as `emailReply`; see open question 4).
- Not acknowledged within `ack_within` (default 15 minutes): one AMP message, priority `high`, to each agent in
  `escalate_to`, with alias, sender domain, the time it arrived, the original agent and the delivery id. No subject
  or body. It escalates once; an alert still open at the next postmaster digest is listed there.
- Pending acks older than 7 days are dropped and counted.

**Watchdog: polling stopped.**
- A group whose last successful poll is older than `poll_stale_after` of its own ticks (counting only ticks inside
  its window), or a mailbox in login backoff, raises one alarm to `escalate_to`. One alarm per outage; one
  "recovered" message when polling works again.
- The watchdog runs inside the gateway, so it cannot report the gateway's own death. That is the front desk
  supervisor's job through `/health` (open question 5). `/health` gains `imap: { mode, lastPollOk per group,
  alarmsOpen }`.

**Daily postmaster digest** (to one agent, at `at` in `timezone`): counts for the last 24 hours per alias and group:
delivered, by trust class, spoofed (quarantined), spam folder counts, dead letters, delivery retries, SMTP sent and
failed, open urgent alerts, polling alarms, and the authserv-ids seen. Sender domains, no subjects, no bodies.

**Weekly sent report** (to another agent, `day` at `at`): per alias, mail sent and failed through each transport,
recipient domains (top 10) and counts. No subjects, no bodies. Built from the sent ledger (3.8).

### 3.7 SMTP outbound (send-as)

- A second transport in `outbound.ts`. The agent → gateway message does not change: `emailReply` as today, and
  the same `[EMAIL-SENT]` / `[EMAIL-FAILED]` confirmations.
- **Transport choice**: a `from` address listed in `imap.outbound.send_as` goes out by SMTP through that mailbox;
  any other `from` goes through Mandrill as today.
- **Send-as check** (SMTP only in this change): the requesting agent (the AMP envelope `from`) must be in the
  alias's `agents`. Otherwise `[EMAIL-FAILED]` with reason "not allowed to send as <alias>", and an audit line.
  The same check for Mandrill belongs to F001.
- Each alias is configured as **send-as** in Workspace for the mailbox user. The gateway logs in to
  `smtp.gmail.com` (465, TLS, certificate checked) as the mailbox user and sets `From:` to the alias. Gmail
  rewrites `From` to the primary address when the alias is not configured: the shadow day checks each alias once
  (rollout step 3).
- Auth: an app password now, from the credentials file (3.9); OAuth (XOAUTH2) later under F001. The transport
  takes the credential through one function so the switch touches nothing else.
- Headers: `Message-ID` generated by the gateway on the alias's domain and kept with the request, `In-Reply-To`
  and `References` from `inReplyTo`. Gmail files SMTP mail in the mailbox's Sent folder by itself.
- Library: `nodemailer` (new dependency; SMTP by hand is not worth writing).
- **Failures**:
  - Permanent (5xx, bad recipient, auth refused): `[EMAIL-FAILED]` at once with the reason.
  - Transient (4xx, timeout, connection lost): the request is moved to `{STATE_DIR}/outbound-retry/` with an
    attempt count and retried after 1, 5, 15 minutes; then `[EMAIL-FAILED]`. A retry reuses the same Message-ID, so
    a receiving server that already took it can drop the copy.
  - Today's Mandrill path deletes a request whose send threw, without telling the agent. The SMTP path never does;
    the Mandrill path gets the same `[EMAIL-FAILED]` on throw as a small fix in this change.
- Every send, either transport, appends to the sent ledger.
- Logs: alias, recipient **domain**, transport, result. No subject, no body (today's Mandrill log line prints the
  subject and full addresses; it is changed to the same form).

### 3.8 State

On the gateway's data disk, `STATE_DIR` (default `./data`, the same key the Lark gateway uses), not under
`ATTACHMENTS_PATH`:

| File | Contents |
|---|---|
| `imap-state.json` | per mailbox, folder and group: `uidValidity`, `lastUid`, `retries`; delivery keys `(Message-ID, agent) → time`; spoofed records; dead letters |
| `timers.json` | pending acks; last digest and report times; last successful poll per group; open alarms |
| `sent-ledger.jsonl` | one line per send: time, alias, recipient domain, transport, status, AMP message id. Kept 35 days |
| `outbound-retry/` | transient SMTP failures waiting for a retry |
| `shadow/` | the same files for shadow mode, never read in live mode |

- Written as today's dedupe store does: write a temp file, then rename; mode `0600`. The previous version is kept
  as `.bak`.
- An unreadable state file does **not** start fresh (fresh means "first run", which skips everything that arrived
  since the last good cursor). The gateway tries `.bak`; if that fails too, IMAP stays stopped, `/health` says
  why, and the watchdog alarms. The operator deletes the file to accept a first run.

### 3.9 Configuration and secrets

New environment keys:

| Key | Default | Meaning |
|---|---|---|
| `MAIL_IMAP_MODE` | `off` | `off`, `shadow` or `live` |
| `MAIL_SMTP_MODE` | `off` | `off`, `shadow` or `live` |
| `STATE_DIR` | `./data` | state files (3.8) |
| `IMAP_SEED_FILE` | (unset) | one-time cursor seed for go-live (section 6) |

Mailbox credentials go in the credentials file the gateway already reads (`CREDENTIALS_FILE`), mode `0600`, or are
supplied by the front desk's secret store into that file. Never in `routing.yaml`, never in `.env`, never returned
by `/api/config`:

```yaml
mandrill:
  api_key: "..."
  webhook_keys: { acme: "..." }
mailboxes:
  acme-desk:
    username: desk@acme.example
    app_password: "..."
```

With `MAIL_IMAP_MODE` or `MAIL_SMTP_MODE` not `off`, a missing credential for a configured mailbox stops that
mailbox (not the gateway) and alarms. The `mandrill` section stays required only while a Mandrill route or tenant
is configured, so a company on IMAP and SMTP alone can run without one.

### 3.10 Shadow mode

`MAIL_IMAP_MODE=shadow` and `MAIL_SMTP_MODE=shadow` run for one day before going live.

- IMAP: polls on the real schedules, classifies, routes, resolves the agent, decides spam handling. It delivers
  **nothing** (no AMP message), saves no attachment, and writes state only under `STATE_DIR/shadow/`.
- One log line per mail: mailbox, group, UID, alias matched (or "default"), agent, trust class, sender domain,
  authserv-ids seen, which header the alias came from, size, attachment count. **No subject, no body, no full
  address of an outside sender.**
- SMTP: an `emailReply` for a send-as alias is checked (send-as rule, headers built) and logged, not sent. The
  agent gets `[EMAIL-FAILED]` with reason "gateway in shadow mode", so it never believes a mail went out.
- Timers: computed and logged ("would escalate", "would send digest"), nothing sent.
- The company's current mail process keeps running during the shadow day; it is what the shadow log is compared
  with.

## 4. Failure modes

| Failure | Behaviour |
|---|---|
| IMAP login refused | 3 in a row: 60-minute pause, alarm; no retry storm |
| Network down | Back off; groups catch up from their cursors; stale-poll alarm if it lasts |
| AI Maestro unreachable or refuses | Cursor held, retried next poll; dead letter after 5; counted in the digest |
| UIDVALIDITY changed | No replay; dedupe holds; logged; in the digest |
| Message over `max_fetch_bytes` | Delivered with headers only, marked as truncated |
| Header unparseable | Skipped with a log line (UID only); cursor moves on |
| Alias in no group | Default group, tenant default agent |
| State file corrupt | `.bak`, else IMAP stops and alarms (never a silent first run) |
| Gateway restarted mid-batch | Resumes from the last saved mail; dedupe stops a repeat |
| SMTP transient | Retry 1/5/15 min, then `[EMAIL-FAILED]` |
| SMTP permanent | `[EMAIL-FAILED]` at once |
| Alias not send-as in Workspace | Gmail rewrites `From`; caught on the shadow day check; listed as a rollout step |
| Agent asks to send as an alias it does not own | `[EMAIL-FAILED]`, audit line |
| Clock change or DST | Ticks recomputed from `timezone`; a missed slot fires once |
| Gateway process dead | Not visible to its own watchdog; the front desk supervisor checks `/health` |

## 5. Test plan

The repo's runner is `node --test` with `tsx`; the tests follow it (the brief said vitest; see open question 8).

Fakes:
- **Fake mailbox client** implementing the same interface as the bridge's `MailboxClient` (open, fetch headers
  since, fetch message, close), for the engine and timer tests, as the bridge does.
- **Fake IMAP server**: a small scripted TCP server in the test (LOGIN, CAPABILITY, LIST with `\Junk`, EXAMINE,
  UID SEARCH, UID FETCH, LOGOUT), for the real client. It fails the test on any `STORE`, `COPY`, `MOVE`,
  `EXPUNGE`, `SELECT` or a non-PEEK fetch.
- **Fake SMTP server**: `smtp-server` (dev dependency) receiving in-process; scripted 4xx and 5xx answers.
- **Fake AI Maestro**: an HTTP server answering `/api/v1/route` (ok, 500, timeout) and recording requests.
- **Fixed clock** passed in, for schedules, windows, DST and timers.

Cases:
1. First run sets every group cursor to the highest UID and delivers nothing.
2. A group delivers only its aliases; the default group takes unmatched and Bcc mail.
3. A mail to two aliases of two agents is delivered to both; a replay to the same agent is skipped.
4. UIDVALIDITY change: no replay, new mail still delivered, dedupe holds.
5. AI Maestro fails on mail 2 of 3: mail 1 delivered, 2 retried next poll, 3 not skipped; dead letter after 5.
6. Restart between mails: no repeat, no loss.
7. Business-hours group does not poll outside the window and catches up at opening; DST switch day.
8. Trust table: the bridge's 15 classification cases, ported as fixtures (topmost header with our authserv-id,
   alignment by organisational domain, forged headers, empty `authserv_id` never trusts).
9. Spoofed mail is not delivered, leaves no subject or sender text in any message, appears as a count.
10. Spam folder `ignore`, `count`, `deliver` each do only what they say.
11. Delivered payload equals today's Mandrill payload for the same mail, plus the new fields; content security
    and quarantine apply.
12. `routing.yaml` with a password key, an alias in two groups, or no default group is refused.
13. Watchdog: urgent delivery not acked in 15 min escalates once to each agent; an `emailReply` with the matching
    `inReplyTo` or an `emailAck` clears it; nothing is escalated for a non-urgent alias.
14. Stale-poll alarm fires once per outage and sends one recovery message; login backoff alarms.
15. Postmaster digest and sent report: counts right, no subject or body anywhere in them.
16. Timer code cannot reach a mail transport (a test asserts the timer module imports neither).
17. SMTP: From is the alias; In-Reply-To and References set; send-as refused for a non-owner; 4xx retried then
    `[EMAIL-FAILED]`; 5xx failed at once; the retry reuses the Message-ID.
18. Mandrill send that throws now answers `[EMAIL-FAILED]`.
19. Shadow: no AMP message, no SMTP connection, no attachment written, state only under `shadow/`; log lines carry
    no subject or body (asserted on captured output).
20. Corrupt state: `.bak` used; both bad: IMAP stopped and alarmed, no first run.
21. Credentials never appear in `/api/config` or the logs.

## 6. Rollout

1. Merge this spec. Implement behind `MAIL_IMAP_MODE=off` and `MAIL_SMTP_MODE=off`; nothing changes for current
   users until they set them.
2. On the company's front desk: add the mailbox credential, configure groups, routes, `send_as` and timers.
3. **Shadow, one day.** Both modes `shadow`. Check from the log: the authserv-id seen in real mail; how many mails
   fell to the default group (alias detection coverage); per-alias counts against what the current process
   announced. Send one test mail from each send-as alias by hand in Workspace to confirm send-as is set.
4. **Go live.** Stop the company's current mail process and note its cursor (UIDVALIDITY and last UID). Write it to
   `IMAP_SEED_FILE`; at start, each group cursor of that folder starts there when the UIDVALIDITY matches (else the
   first-run rule applies and is logged). This closes the gap between the two without delivering anything twice.
   Set `MAIL_IMAP_MODE=live`, then `MAIL_SMTP_MODE=live`.
5. Watch the first postmaster digest and the first week's sent report.
6. **Rollback**: set both modes to `off` and restart the previous process; the gateway's cursor can seed it back the
   same way.

## 7. Open questions

1. **Alias detection for Bcc mail.** Headers miss an alias that was Bcc'd. Gmail's IMAP extension can search
   `X-GM-RAW "deliveredto:<alias>"`, which matches the alias the mail was delivered to. Use it per group on Google
   (provider-specific), or stay with headers plus the default group? The shadow day shows how often it matters.
2. **IMAP library.** Port as is with `imap` (what the bridge uses, unmaintained), or use `imapflow` (maintained)
   and port only the engine, trust and state logic?
3. **What counts as urgent.** Per alias (`urgent: true`) only, or also by sender (an operator) or by content? This
   spec has per alias only.
4. **The acknowledgement.** Is a reply plus an `emailAck` payload type right, or does AMP already define a read or
   acknowledgement receipt that should be used instead? If not, raise it with the AMP spec before inventing one.
5. **Who watches the gateway.** The front desk supervisor polling `/health` is assumed; confirm it exists and who it
   alarms.
6. **One trust rule for both transports.** The Mandrill path trusts an operator on SPF pass and DKIM valid without
   alignment; the IMAP path uses the aligned rule. Move Mandrill to the aligned rule too (stricter)?
7. **Digest content.** Counts and domains only, as specified, or should the postmaster digest list sanitized
   subjects of spoofed or dead-lettered mail for the postmaster agent?
8. **Test runner.** The brief said vitest; the gateway uses `node --test`. Keep the repo's runner (assumed here)?
9. **Many companies on one front desk.** One gateway process per company, or several tenants and mailboxes in one
   process (the config allows several mailboxes)?
10. **Retention.** 30 days of delivery keys and 35 days of sent ledger: right for the company's records policy?
