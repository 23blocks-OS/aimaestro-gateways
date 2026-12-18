# Email gateway: IMAP inbound, SMTP send-as outbound, timers

**Status:** Partly built. IMAP inbound, SMTP send-as, the AMP pending intake and the mail rules (PRs #24 to #28), the
`/health` mail object and the heartbeat (#29), and the untrusted-content work (#30) are in email-gateway 0.2.x. The
timers (3.6) and the alarms (3.13) are being built. Where this spec and the code differed, this revision describes the
code.
**Created:** 2026-12-13
**Revised:** 2026-12-14 (per-company configuration, routing rules, setup checklist, guard tests, security gate,
monitoring and heartbeat, alias-by-alias cut-over, the front desk VM); 2026-12-14 again (as built: configuration
names, at-least-once delivery, cut-over without a rescan, outbound pending intake, untrusted content)
**Related:** [F001 — Better authentication for every gateway](../../backlog/F001-gateway-authentication.md)

## 1. Summary

A company's always-on mail work moves into this email gateway. The gateway runs on the company's **front desk**: a
small always-on VM that holds the company's channels while its agents sleep. The gateway watches the company's
mailboxes and sends one AMP message to an agent when mail for it arrives. AI Maestro delivers that message and
wakes the agent (3.11).

Agent email is critical infrastructure. A company cannot go live without it. So this spec is written so that the
same code serves every company:

- A company is set up with configuration and secrets only (3.9, section 7).
- Each guard has a test that fails when the guard is removed (5.3).
- A security review is a gate before any real mail is read (section 6).
- Aliases move to the gateway one at a time, each with a check and a rollback (section 8).

This spec adds three things to the existing email gateway. It is not a new gateway.

1. **IMAP** as a second inbound transport beside the Mandrill webhook.
2. **SMTP** as a second outbound transport beside Mandrill, sending as the company's aliases.
3. **Timers**: a watchdog, a daily postmaster digest and a weekly sent report, each one AMP message to an agent.

Example used in this document: the company **Acme** has one Google Workspace mailbox, `desk@acme.example`, with 18
aliases (`sales@`, `support@`, `billing@`, `jobs@`, ...). Each alias belongs to one agent. A second company,
**Example Co** (`other.example`), is used in tests to prove that a new company needs no code change.

### The front desk VM

What the gateway can count on, and must fit in:

- A small VM: 1 vCPU, 768 MB RAM for all gateways on it, Debian 12, Node 24. It is built from the platform's
  gateway image, with this repository checked out at `/opt/aimaestro-gateways`.
- No pm2 and no systemd units. The image's own init starts the gateways. The image's own health check answers
  `{ state: ok, gateways: [] }` when nothing is configured; that check belongs to the image, not to this gateway.
- No secret store inside the VM. Settings and secrets reach it on a **settings disk**: an ext4 image (mode `0600`)
  written from a host file when the VM starts. The host copy is shredded after boot. To change a setting or rotate a
  secret, the operator updates the host file and restarts the VM.
- At first it has no AMP identity, no AI Maestro connection and no heartbeat. All three are setup steps (section 7).

**Mail providers.** This change supports Google Workspace mailboxes (app password, IMAP and SMTP, Sent filed by the
provider). A provider that does not file SMTP mail in Sent by itself needs an IMAP APPEND, which this read-only design
does not do. A provider without basic-auth IMAP and SMTP (for example Microsoft 365) needs OAuth (F001). A company on
such a provider waits for that work; it is not a configuration gap.

### Out of scope

- Waking the agent. AI Maestro does that (3.11). The gateway sends its AMP message as it does today.
- OAuth for Google mail, mutual TLS to AI Maestro, an outbound approval policy: F001.
- IMAP IDLE (push). Polling first; see open questions.
- The platform's heartbeat route. The platform defines it; the gateway only calls it (3.13).

## 2. What exists today (read from `main`)

| Fact | Where |
|---|---|
| Inbound: Mandrill POSTs to `/inbound`; signature checked per tenant; spam drop; `_id` dedupe kept 24 h in `{ATTACHMENTS_PATH}/.inbound-dedup.json` | `server.ts`, `inbound-guard.ts` |
| Request body limit 25 MB, parsed in memory by Express. No limit per attachment, no limit on the attachment count, no check of the attachment type | `server.ts` |
| Routing: AI Maestro email index first, then `routing.yaml` `routes` (exact address, lower-cased) and `defaults` (per tenant); a route is only `{ agent }`, one agent per address. A local route's agent address is built as `<agent>@<AMP_TENANT>.aimaestro.local`; an email index entry may give its own address | `router.ts`, `config.ts` |
| Mandrill routes by the first `To` address only | `server.ts` |
| `routing.yaml` is not validated: unknown keys are ignored, a bad entry is read as `{ agent: undefined }` | `config.ts` |
| `PATCH /api/config/routing` rewrites `routing.yaml` with only `routes` and `defaults`. Any other key in the file is lost | `api/config-api.ts` |
| `AMP_DEFAULT_AGENT` has a built-in fallback agent name. It is only shown (start log, `/api/config`), never used for routing | `config.ts` |
| Content security: operator trust needs the address on `OPERATOR_EMAILS` **and** SPF pass **and** DKIM valid; others wrapped in `<external-content>`; injection scan of subject and text | `content-security.ts` |
| Attachments saved per agent under `inbox/` or `quarantine/` (quarantine only when the injection scan flags the text); file names cleaned by `safeSegment`; paths, not content, go in the AMP message | `server.ts` `saveAttachments` |
| Delivery: one signed `POST /api/v1/route` per mail, payload `type: notification` with `context.channel`, `context.email`, `context.security` | `server.ts` `forwardToAgent`, `amp-sign.ts` |
| Signing key read from `AMP_SIGNING_KEY_FILE`, else `<AMP_INBOX_DIR>/../../keys/private.pem`; Ed25519 only. No key: sent unsigned, and a configuration error when a mail transport is `live`. Signature refused: never sent again unsigned (0.2.11; before, it was) | `amp-sign.ts` |
| AMP identity: with no `AMP_API_KEY`, the gateway registers itself at start and writes the key to `.env` and `~/.agent-messaging/` | `amp-bootstrap.ts`, `config.ts` |
| Outbound: reads the gateway's AMP inbox **from the local file system** every 30 s for `emailReply`; sends through Mandrill; answers `[EMAIL-SENT]` or `[EMAIL-FAILED]`. The request file is deleted after processing, also when the send threw (no `[EMAIL-FAILED]` then). `from` is not checked. Header values and attachments are passed as given | `outbound.ts` |
| Logs: the Mandrill path prints sender and recipient addresses (clipped); outbound prints from, to, cc and subject. The in-memory activity log (`/api/activity`) keeps addresses and subjects | `server.ts`, `outbound.ts`, `api/activity-log.ts` |
| Secrets: `credentials.yaml` (`CREDENTIALS_FILE`), Mandrill section required at start | `config.ts` |
| `/health` is not behind `ADMIN_TOKEN`; `/api/*` is | `server.ts` |
| Tests: `node --test` with `tsx` (not vitest) | `package.json` |

The IMAP logic to port lives in AI Maestro's `tools/email-bridge` (`src/imap-client.ts`, `engine.ts`, `state.ts`,
`trust.ts`, and its trust-split spec). It already does: read-only mailbox (EXAMINE, nothing sets `\Seen`),
UIDVALIDITY + UID cursor, Message-ID dedupe, retry instead of loss with a dead-letter limit, first run announces
nothing old, trust from the receiving server's `Authentication-Results` only, an operator allowlist, and a "spoofed"
class for an allowlisted sender that failed authentication. Three things are **not** ported as they are:

- The bridge starts fresh when its state file is unreadable. The gateway does not (3.8).
- The bridge has built-in defaults that name a host, an agent and a credentials path. The gateway has none (3.9).
- The bridge has a fourth class, `company` (authenticated mail from a company domain). The gateway does not use it in
  this change; such mail is `external`.

## 3. Design

### 3.1 One inbound shape, two transports

Both transports produce one internal record. Everything after it is shared:

```
InboundEmail {
  transport: 'mandrill' | 'imap'
  tenant, mailbox?, folder?, uid?          // imap fields only for imap
  alias                                    // the address it was routed by
  from, fromName, to[], cc[], subject
  messageId, inReplyTo, references
  textBody, htmlBody                       // capped (3.12)
  attachments: { name, type, size, path }[]   // already on disk (3.12, 3.14), never a Buffer
  auth: { spf, dkim, dmarc, via?, authservId? }
  trust: 'operator' | 'external' | 'spoofed'
  spamScore: number | null                 // Mandrill only
}
```

`forwardToAgent` is changed to take an `InboundEmail` instead of a Mandrill `msg`. Content security
(`sanitizeEmail`, the injection scan), attachment storage (inbox or quarantine) and the AMP payload are built once
for both. The payload stays as it is today, plus:

- `context.channel.transport`: `"imap"` or `"mandrill"`.
- `context.email.alias`, and for IMAP `context.email.mailbox`, `context.email.folder` and `context.email.uid`, so
  the agent can read the original with its mailbox tool.
- `context.email.deliveryId`: a gateway id for this delivery, used by the watchdog (3.6).
- `context.email.copy: true` when the agent gets the mail as a copy (3.4).
- `context.email.truncated: true` when a body or the message was cut by a cap (3.12).

Fields that are unknown are omitted, as `signRoute` already does.

### 3.2 IMAP polling

- One TLS connection per poll tick (certificate checked), folder opened with **EXAMINE** (read-only). Fetch with
  `BODY.PEEK[...]` only. The gateway never stores flags, moves, deletes or marks mail as read.
- Headers first (`BODY.PEEK[HEADER]` + size + structure) for every new UID. The full message (`BODY.PEEK[]`) is
  fetched only for mail that will be delivered (not spoofed, not held, not ignored spam), and only up to the
  mailbox's `max_fetch_bytes` (3.12). Above the limit: deliver headers only and say so in the message.
- The full message is streamed to a temporary file under `STATE_DIR/tmp/` and parsed from there with a streaming
  parser. Attachments are written to their folder as they are parsed. A message is never held whole in memory
  (3.14).
- **Poll groups.** Aliases are grouped. Each group has a schedule (3.3) and **its own cursor** per folder:
  `{ uidValidity, lastUid, retries }`. When a group is due it fetches headers for UIDs above its cursor, keeps the
  mail addressed to its aliases, delivers those, and moves its cursor. Mail for other groups is left for them. One
  group is the **default group**: it takes mail that matches no alias (for example a Bcc), and is the catch-all.
- All due groups of one mailbox are polled on the same connection, one after another. No concurrent logins to one
  mailbox. Several mailboxes are polled one after another, never at the same time (3.14).
- Rules carried over from the bridge, per group cursor:
  - **First run** (no cursor): set `lastUid` to the highest UID and announce nothing. In `live` mode a first run is
    allowed only while the mailbox has no live alias (nothing could be missed then), or when
    `MAIL_ALLOW_FIRST_RUN=true` is set for one start. Otherwise a mailbox with no state stops and alarms: a lost data
    disk must never become a silent skip of new mail (3.8).
  - **UIDVALIDITY changed**: log it, alarm (3.13), move the cursor to the highest UID, no replay. The Message-ID
    dedupe still holds.
  - **Dedupe**: a delivery key `(Message-ID, agent)` is kept 30 days (at most 5,000 keys per mailbox). A mail
    addressed to two aliases of two agents goes to both; the same mail never goes twice to one agent. A mail with no
    Message-ID uses `uid-<mailbox>-<folder>-<uidValidity>-<uid>` as its key.
  - **Retry instead of loss**: a failed AMP delivery stops that group's batch at the failed mail; the cursor stays
    below it; the next poll retries. After `max_send_retries` (default 5) the mail is dead-lettered: one log line
    with UID and a hash of the Message-ID, a dead-letter record in state, a dead-letter alarm (3.13), and the cursor
    moves on.
  - **A connection problem is not a delivery failure.** A dropped connection (the IMAP library marks it unusable
    and fails the fetch with `NoConnection`), or a message body not read within 5 minutes (a server that stalls), ends
    the poll with a network backoff. The mail is not counted against `max_send_retries`, so network trouble never
    dead-letters a mail; the next poll reads it again. Every stream of the stopped read is destroyed, and LOGOUT on a
    stalled connection waits 5 seconds at most. A body read is counted against that one mail (folder,
    UIDVALIDITY, UID; in state as `bodyTimeouts`) and saved before it starts, and cleared when it ends, so a read
    that never ends (a stalled or dropped connection, or a mail that brings the process down) stays counted. A mail
    whose body cannot be parsed is counted the same way (and, being its own error, also against
    `max_send_retries`; with the defaults the headers-only delivery comes first). After
    `max_body_timeouts` (default 3) such reads the mail is delivered with
    its headers only and marked (`context.email.bodyTimedOut`, a line in the message: open it in the mailbox), the
    cursor moves on, and the postmaster digest counts it. Every group and the held replay of that mail see the same
    count. A stall is never dead-lettered; the mail stays in the mailbox. Held mail is handled the same way, so a stalled held mail never blocks the groups.
  - **At-least-once delivery.** The state is saved after every mail and after every agent of a mail. A mail is never
    lost by a crash. A crash after AI Maestro took a mail and before that save sends it again at the next start, so
    an agent can, rarely, get the same mail twice. The gateway does not rely on AI Maestro to remove the repeat
    (3.11).
- **Login failures**: after 3 failed logins in a row the mailbox stops polling for 60 minutes (so the provider does
  not lock the account) and the watchdog alarms (3.13). Network errors back off 1, 2, 5, 10 minutes.

### 3.3 Schedules and time zone

Schedules are named and reused by groups (shape in 3.9):

- `every` is a duration (`m` or `h`), at least `1m`.
- `window: business_hours` polls only inside the window. Outside it the group does not poll. The first poll after the
  window opens catches up from the cursor, so nothing is lost, only delayed.
- Ticks are aligned to the wall clock in `timezone` (a 30-minute group polls at :00 and :30), so a restart does not
  shift them. A tick missed while the gateway was down is run once at start, not once per missed tick.
- DST is handled with `Intl` and the IANA zone name. No new dependency.

### 3.4 Routing

Routing decides, for one mail in one folder of one mailbox, which agents get it. The rules, in order:

1. **Which aliases the mail was sent to.** Every address in `To`, `Cc`, `Delivered-To` and `X-Original-To` is parsed
   with an address parser. An alias matches only by **exact address, case-insensitive**: never a substring, never a
   display name. A sub-address (`sales+x@acme.example`) is not `sales@acme.example`; it falls to the default group.
   Every configured alias of the mailbox found there counts. None found: the default group, routed to the tenant
   default.
2. **The agent for each alias.** On the IMAP path a `routes` entry is the authority: it carries `agent` (or `agents`),
   `urgent`, `urgent_rules` and `from_rules`. An alias with no route uses AI Maestro's email index, as today. If the index cannot be reached for such
   an alias, the delivery fails and is retried (3.2); it does not fall through to the tenant default, so a short outage
   never sends mail to the wrong agent. Mail that matched no alias goes to the tenant's `defaults`. Several aliases may
   name the same agent. Every agent name in the configuration (`agent`, `agents`, `from_rules`, `hold`, `alerts`,
   `default_agent`, `escalate_to`, `send_as.agents`, timer targets) is turned into a full AMP address by the rule in
   3.9 before use. A mailbox may set `default_agent` for its unmatched mail instead of the tenant default.
3. **Sender rules.** A route may have `from_rules`: mail from a given sender (exact address, or `@domain` for exactly
   that domain) to that alias goes to another agent (`agent`), or to several (`agents`), instead. A sender rule applies **only when the sender is
   authenticated** by the mailbox's own server (the aligned rule in 3.5). Otherwise anyone could pick the agent by
   writing a `From`. An unauthenticated match is logged and the route's normal agent gets the mail.
4. **Copies.** A route may name several agents with `agents: [owner, ...]`. The first owns the alias; each other
   agent gets the same mail as a copy (`context.email.copy`). Each copy is its own delivery, with its own dedupe key
   `(Message-ID, agent)`.
5. **Hold.** An agent on the hold list gets nothing (see below). Other agents for the same mail are not affected.
6. **Live.** An alias is delivered only for UIDs inside one of its `live_aliases` entries (3.9, section 8). Mail for
   an alias that is not live is handled as in shadow mode: logged (3.10), not delivered.

The headers in step 1 are written by the sender, so they choose the route, never the trust (3.5). A mail Bcc'd to one
alias with another alias in `To` goes to the `To` alias; see open question 1.

The configuration is reloaded by `reloadRouting`; groups and schedules take effect at the next tick. A reload that
fails validation is refused and the previous configuration stays in force (3.9). A change of `folder` or `host`
resets that mailbox's cursors with the first-run rule.

The Mandrill path keeps routing by the first `To` address. It has `agents` (copies, one dedupe key per agent) and
`from_rules` (only for an authenticated sender: SPF pass and DKIM valid, 3.5). It has no hold list and no
`live_aliases`.

**Urgent by rule** (IMAP). A route may have `urgent_rules: [{ from, subject_prefix, max_per_hour }]`: mail from an
authenticated sender whose subject starts with the prefix (case and leading spaces ignored) goes out with priority `high`, at most `max_per_hour` an hour
per rule; past the cap it goes at normal priority. **Whole body by sender** (IMAP): a mailbox's `full_body_senders`
keeps the whole body of an authenticated sender's mail (no `max_body_chars` cut); it is still wrapped, and still cut to
fit AI Maestro's message limit (3.12).

#### 3.4.1 Hold list

An operator can put an agent on hold, for example while it is moved or repaired. The mail stays in the mailbox (the
gateway never changes the mailbox anyway). The question is the cursor: a group's cursor cannot wait for one held
agent, or every other alias in the group would stop too.

- When a mail's only target is held, the gateway writes a **held record** to state:
  `{ agent, mailbox, folder, uidValidity, uid, messageId, alias }`. It then moves the cursor on. The record and the
  cursor are saved in the same write, so a crash cannot lose one without the other.
- For a mail with several targets, the unheld targets get it now; a held record is written for each held one.
- The hold list is `imap.hold`: a list of agent names.
- At most 5,000 held records per agent. When more arrive, the oldest records stay, the new mail is not recorded,
  and an alarm says how many were dropped. The mail is still in the mailbox.
- **When the hold lifts** (the agent is removed from `hold` and the configuration is reloaded), the held mail is
  replayed: the gateway fetches each held UID again (EXAMINE and PEEK, as always) and delivers it in UID order, at
  most 50 per poll tick, with the normal dedupe, trust and caps. If the folder's UIDVALIDITY has changed, it searches
  by Message-ID (`UID SEARCH HEADER Message-ID`) and takes the lowest UID found. If that mail's Message-ID is not
  exactly the same, the held record counts as gone; higher matches are not tried and are never delivered (a sender
  chooses its Message-ID). A held record with no Message-ID is gone after a UIDVALIDITY change. A mail no longer in the mailbox is counted as "gone
  while held". A held mail that cannot be delivered is retried and dead-lettered like any other.
- A per-agent choice (`on_release: summary`, one message that lists the held mail instead of the mail) is not built.
- Holds are read at start. On the front desk every configuration change is a VM restart, so a hold lifts at the next
  start.
- A held record is deleted once it is delivered or found gone. The postmaster digest counts held mail
  per agent.

#### 3.4.2 Bounces and complaints

A mailbox may name `alerts.bounce` and `alerts.complaint`: agents told about delivery failures and spam complaints for
that mailbox, in addition to normal routing.

- A **bounce** is a mail with `Content-Type: multipart/report; report-type=delivery-status`. A **complaint** is a
  mail with `report-type=feedback-report` (ARF).
- For each one, each alert agent gets one short AMP message, never the report itself. It is built from the report's
  headers only: mailbox, folder, UID, the alias it was sent to, the domain of the reporting server (the report's
  `From`), and the domains of `X-Failed-Recipients` (at most 10). No subject, no body. The original Message-ID and
  the status code are inside the report's body, so they are not in the notice; the agent reads the report in the
  mailbox if it needs them.
- These reports come from mail servers and can be forged, so the alert is information only. Nothing outside the
  gateway is retried or stopped because of it.
- Each notice is its own delivery, with its own dedupe key, so it is sent once. A notice AI Maestro refuses is
  counted (`alert-failed`) and logged; it never holds the mail or the cursor. It is sent again only when the mail
  itself is retried. An alert agent on the hold list gets no notice (counted). An agent that already gets
  the mail by routing gets no notice. The notice follows `live_aliases` like the mail.
- The mail itself is still routed by the normal rules.

#### 3.4.3 Spam folder

The spam folder has its own cursor and schedule. `mode`:

- `ignore`: never opened.
- `count` (default): headers only; counted per alias and sender domain in the postmaster digest. No subject, no body,
  nothing delivered.
- `deliver`: routed like the inbox, but trust is forced to `external`, attachments go to `quarantine/`, and
  `context.security.spam_folder: true` is set.

### 3.5 Sender trust

Ported from the bridge's `trust.ts`, with the same rules for the classes kept here:

- Authentication is read only from the **topmost** `Authentication-Results` header whose authserv-id equals the
  mailbox's `authserv_id` (for Google Workspace, `mx.google.com`). Every other such header, `Received-SPF`, `ARC-*`
  and `X-*` count for nothing. The gateway never runs SPF or DKIM itself. An empty `authserv_id` trusts nobody. Without `authserv_id` (F170 G8: providers that add no `Authentication-Results`) every sender of that mailbox is outside: trusted senders, sender rules and urgent rules are off for it, nothing is quarantined as spoofed, and the start logs it once.
- Passed means `dmarc=pass`, or `dkim=pass` with `header.d` aligned to the From domain, or `spf=pass` with
  `smtp.mailfrom` aligned, alignment by organisational domain (Public Suffix List, `tldts`).
- Only the From **address** counts: not the display name, not `Reply-To`, not `Sender`.
- The operator allowlist is today's `OPERATOR_EMAILS` plus an optional per-mailbox `operator_senders` list. Today
  `OPERATOR_EMAILS` holds exact addresses only. This change adds `@domain` (exactly that domain, no subdomains), as
  the bridge has it, for both transports; `PATCH /api/config/security` accepts it.

| Class | Rule | What happens |
|---|---|---|
| operator | on the allowlist and authenticated | delivered unwrapped, like Mandrill operator mail today |
| external | not on the allowlist | delivered wrapped in `<external-content>`, scanned, attachments by scan result and type (3.12) |
| spoofed | on the allowlist but not authenticated | **quarantined**: not delivered to the routed agent. Attachments, if fetched at all, go to `quarantine/`. A record (UID, Message-ID hash, alias, sender domain, reason) is kept in state and counted in the postmaster digest. Nothing the sender wrote is put in any message |

The same "authenticated" result decides whether a sender rule applies (3.4).

The Mandrill path needs SPF pass, DKIM valid and DMARC pass (0.2.15, open question 6); Mandrill's webhook carries no
DMARC result today, so no Mandrill sender is an operator and no sender rule applies to Mandrill mail. Mandrill routes on
`msg.email`, the address it received the mail at, not the first `To` the sender wrote.

### 3.6 Timers

Timers live in the gateway. Each fire sends **one AMP message** to an internal agent. A timer **never sends mail**,
and never to an outside person: timer code has no access to the SMTP or Mandrill transport. Timer clocks are in state
(3.8); a slot missed while the gateway was down fires once at start. The first start with a timer configured (no
slot recorded yet) does not fire a slot that passed before it.

**Watchdog: unacknowledged urgent mail.**
- A delivery for an alias with `urgent: true` is sent with AMP priority `high` and recorded as a pending ack:
  `{ deliveryId, messageId, alias, agent, deliveredAt }`. A copy (3.4) is for information and is not recorded.
- In this change it is acknowledged only when an `emailReply` from that agent (or an agent in `escalate_to`) whose
  `inReplyTo` equals that Message-ID is **sent** (SMTP or Mandrill accepted it). A refused or shadow-mode reply does
  not count. No new AMP payload type is defined here. A separate acknowledgement, for urgent mail that needs no
  reply, waits for open question 4.
- Not acknowledged within `ack_within` (default 15 minutes): one AMP message, priority `high`, to each agent in
  `escalate_to`, with alias, sender domain, the time it arrived, the original agent and the delivery id. No subject or
  body. It escalates once; an alert still open at the next postmaster digest is listed there.
- Pending acks older than 7 days are dropped and counted.

**Polling, cursor and dead-letter alarms**: 3.13.

**Daily postmaster digest** (to one agent, at `at` in `timezone`): counts for the last 24 hours per alias and group:
delivered, copies, by trust class, spoofed (quarantined), held, spam folder counts, bounces and complaints, dead
letters, delivery retries, SMTP sent and failed, open urgent alerts, polling alarms, and the authserv-ids seen. Sender
domains, no subjects, no bodies.

**Weekly sent report** (to another agent, `day` at `at`): per alias, mail sent and failed through each transport,
recipient domains (top 10) and counts. No subjects, no bodies. Built from the sent ledger (3.8).

### 3.7 SMTP outbound (send-as)

- A second transport in `outbound.ts`. The agent → gateway message does not change: `emailReply` as today, and the
  same `[EMAIL-SENT]` / `[EMAIL-FAILED]` confirmations.
- **Transport choice**: a `from` address listed in `outbound.send_as` goes out by SMTP through that mailbox. A `from` on
  the domain of any configured alias or mailbox, but not in `send_as`, is refused with `[EMAIL-FAILED]` ("not a
  send-as alias"): an agent cannot use Mandrill to send as a company address nobody gave it. Any other `from` goes
  through Mandrill as today, and only while Mandrill is configured; without Mandrill it is refused.
- **Send-as check** (SMTP only in this change): the requesting agent must be in the alias's `agents`, and the alias
  must be live (an entry with no `until_uid`; a rolled-back alias is not live for sending). The requester is the AMP
  envelope `from` of a message AI Maestro verified. It is compared as a **full AMP address** with the full addresses of
  `agents` (3.9), never by name or local part. A request with no envelope `from` is refused; the sender-folder name
  that `outbound.ts` falls back to today is not used. A mailbox stopped by a configuration error stops its `send_as`
  aliases too. Otherwise `[EMAIL-FAILED]` with reason
  "not allowed to send as <alias>", and an audit line. The same check for Mandrill belongs to F001.
- **Request checks** before anything is sent (refused with `[EMAIL-FAILED]` and the reason): no CR or LF in any header
  value (`from`, `fromName`, `to`, `cc`, `bcc`, `subject`, `inReplyTo`); every address parses as one address; at most
  50 recipients; at most 20 attachments of at most 20 MB each, and at most 20 MB for the whole request (bodies and base64
  attachments)
  (fixed caps in `outbound.ts`, not settings). Header values are passed to the mail library as structured fields,
  never as raw header text.
- **Recipient allow-list** (optional): with `imap.outbound.allowed_recipients` set (addresses and `@domain`), every
  `to`, `cc` and `bcc` must match one entry, on SMTP and on Mandrill, or the request gets `[EMAIL-FAILED]`. A
  malformed list refuses the routing file.
- **Outbound attachments** are built by the gateway from `{ name, type, content }` (base64) only. Any other field the
  agent sends (`path`, `href`, `raw`, ...) is refused. `nodemailer` runs with `disableFileAccess` and
  `disableUrlAccess`, so an attachment can never read a file on the front desk (such as the credentials file) or
  fetch a URL. `name` and `type` get the same CR/LF check as headers.
- Each alias is configured as **send-as** in the mail provider for the mailbox user. The gateway logs in to the
  mailbox's SMTP host (Google: `smtp.gmail.com`, 465, TLS, certificate checked) as the mailbox user and sets `From:`
  to the alias. Gmail rewrites `From` to the primary address when the alias is not configured; the setup checklist
  checks each alias (section 7, step 3).
- Auth: an app password, or since 0.2.21 (F170 G1) OAuth (XOAUTH2) for Google and Microsoft, from the credentials
  file (3.9); the gateway renews the access token itself (`oauth.ts`, README "SMTP send-as"). The transport takes the
  credential through one function (`smtpCredential`).
- TLS: implicit TLS on 465 or, since 0.2.21 (G9), STARTTLS with TLS required (`smtp.security`, default by port: 587
  `starttls`, any other `tls` as before). Never plain text; the certificate is always checked.
- Headers: `Message-ID` generated by the gateway on the alias's domain and kept with the request; `In-Reply-To` and
  `References` from `inReplyTo`. Gmail files SMTP mail in the mailbox's Sent folder by itself.
- Library: `nodemailer` (new dependency; SMTP by hand is not worth writing).
- **Failures**:
  - Permanent (5xx, bad recipient, auth refused): `[EMAIL-FAILED]` at once with the reason.
  - Transient (4xx, timeout, connection lost): the request is moved to `{STATE_DIR}/outbound-retry/` with an attempt
    count and retried after 1, 5, 15 minutes; then `[EMAIL-FAILED]`. A retry reuses the same Message-ID, so a
    receiving server that already took it can drop the copy.
  - Today's Mandrill path deletes a request whose send threw, without telling the agent. The SMTP path never does; the
    Mandrill path gets the same `[EMAIL-FAILED]` on throw as a small fix in this change.
- **Send mode per address (G5, 0.2.20).** A `send_as` entry may set `mode: off | shadow | live`, independent of
  `live_aliases`. Without `mode` an alias behaves as before (the rule above: `MAIL_SMTP_MODE` decides, and in `live`
  the alias must be live in `live_aliases`). With `mode`, `MAIL_SMTP_MODE` is the ceiling (`off` refuses every
  alias; `shadow` makes every alias with a mode shadow), and below it: `off` refuses ("sending is off for <alias>");
  `shadow` runs every check of a live send (send-as, allow-list, AMP attachments, credential, daily cap), sends
  nothing and answers `[EMAIL-SHADOW]`; `live` sends without a `live_aliases` entry (send without receive). A shadow
  send is a ledger line with `status: shadow`, counted per alias in `/api/stats` `shadowSends`; the cap, reports and
  digest skip it, and it does not acknowledge the urgent watchdog.
- **AMP attachments on a send (G10, 0.2.20).** Besides inline base64 attachments, a request may carry AMP attachments
  (`payload.attachments`, provider form). Their declared sizes and count are checked with the inline ones first;
  they are fetched last, after every other check, only from AI Maestro's
  attachment content path (`/api/v1/attachments/<id>/content?token=`), from an origin in `AMP_ATTACHMENT_ORIGINS` or
  else from the gateway's own AI Maestro, with no redirect, read up to the declared size, and sent only when size and
  SHA-256 match. `afp://` references and a `scan_status` other than `clean`/`basic_clean` are refused. The caps
  above cover inline and fetched attachments together.
- Every send, either transport, appends to the sent ledger.
- Logs: alias, recipient **domain**, transport, result. No subject, no body, no outside address. Today's Mandrill log
  line and activity entries are changed to the same form.

**Where outbound requests come from on the front desk.** Today the gateway reads its AMP inbox from the local file
system. On the front desk VM there is no AI Maestro, so that folder is not there. On the front desk the gateway reads
its requests through AMP's pending-messages API on the AI Maestro it is connected to (`GET /api/v1/messages/pending`
with its AMP key, acknowledged after the request is processed). This is an existing AMP mechanism; no new message
type. The file-system reader stays for a gateway that runs on the AI Maestro host. Which reader runs is set by
`OUTBOUND_SOURCE` (3.9).

**The pending intake** (`OUTBOUND_SOURCE=amp-pending`, built in 0.1.12):

- The gateway asks for its pending messages on each outbound poll. A request is acknowledged only after it was sent,
  put in the SMTP retry queue, or answered with `[EMAIL-FAILED]`.
- A ledger, `{STATE_DIR}/outbound-processed.json`, records each id as `started` before the send and `done` after the
  answer, both before the ack. A crash before the ack never sends a mail again: when the queue hands out an id the
  ledger has as `done`, the gateway acknowledges it without a second send. An id the ledger has as `started` (the
  gateway stopped during the send) is answered `[EMAIL-FAILED]` (it may or may not have gone out; the agent is told to check the Sent folder; it is not
  sent again), unless that
  request is waiting in the SMTP retry queue, where the retry owns it. The agent decides whether to send again.
- The ledger keeps an id for 7 days, at most 5,000 ids.
- An unreadable ledger (and its `.bak`) stops the intake; it is never read as empty.
- The pending answer is size-capped and its shape is checked before use.
- `envelope.from` is a claim: a request is sent only when its pending entry carries AI Maestro's `verification` record
  with `state: verified` (the sender's signature was checked when it was queued). Any other request is acknowledged,
  never sent and never answered (the answer would go to whoever the claim names), and logged as a security event.
  AI Maestro's queue paths must therefore store the record (its `queueForRemoteAgent` does; the older fallbacks at
  `services/amp-service.ts` do not, so their requests are refused). Requests must be signed: an unsigned one is
  stored `unverified` and refused. The files intake (`OUTBOUND_SOURCE=files`) applies the same rule to the inbox
  file's `local.verification`.
- Known limit (AI Maestro): for a mesh-forwarded message, `verified` proves the key on first contact only (an address
  whose key this host has not pinned yet). A mesh forward that claims a local agent's address should be checked
  against that agent's registered key; that change belongs to AI Maestro.
- A request that waited more than 24 hours (`queued_at`, else `envelope.timestamp`) is answered `[EMAIL-FAILED]` and
  not sent.

**The gateway must be registered so its mail is queued.** A message routed to the gateway's AMP address must land in
AI Maestro's pending queue for that address; otherwise it is written to a file inbox on the AI Maestro host, which the
front desk cannot read. Read from AI Maestro's code, a gateway registered with `/api/v1/register` is not yet treated
that way. This is pending an AI Maestro change (its own change, not part of this gateway): for example, an agent
registered through the API, with no folder on that host and no session ever linked, gets AMP delivery as the AMP spec
describes (WebSocket, else webhook, else the pending queue). Until it ships, `MAIL_SMTP_MODE=live` on a front desk
waits for it (open question 11). Inbound (IMAP) does not
depend on it.

### 3.8 State

On the gateway's data disk, `STATE_DIR` (default `./data`, the same key the Lark gateway uses). Not under
`ATTACHMENTS_PATH`, and not on the settings disk:

| File | Contents |
|---|---|
| `imap-state.json` | per mailbox, folder and group: `uidValidity`, `lastUid`, `retries`, `cursorMovedAt`; delivery keys `(Message-ID, agent) → time`; held records; spoofed records; dead letters; `bodyTimeouts` (body reads that did not finish, per folder, UIDVALIDITY and UID; kept while a cursor of the folder is below the UID or a held record points at it, then pruned) |
| `timers.json` | pending acks; last digest and report dates; open alarms; dead letters and UIDVALIDITYs already alarmed; dead letters waiting for the next hourly alarm; messages waiting for AI Maestro; last heartbeat result (the last successful poll per group is in `imap-state.json`) |
| `sent-ledger.jsonl` | one line per send: time, alias, recipient domain, transport, status, AMP message id. Kept 35 days |
| `outbound-retry/` | transient SMTP failures waiting for a retry |
| `outbound-processed.json` | `OUTBOUND_SOURCE=amp-pending`: AMP message id → `started` or `done` and time, so a request the queue hands out again is not sent twice; kept 7 days, with a `.bak` |
| `tmp/` | messages being parsed (3.2); emptied at start |
| `shadow/` | the same files for shadow mode, never read in live mode |

- Spoofed records are capped per mailbox by `max_spoofed_records` (default 5,000); the oldest are dropped and
  counted. Dead-letter records are capped at 1,000 per mailbox; the oldest are dropped. Delivery keys are capped as in 3.2.
- Written as today's dedupe store does: write a temp file, then rename; mode `0600`. The previous version is kept as
  `.bak`.
- An unreadable state file does **not** start fresh. (Fresh means "first run", which skips everything that arrived
  since the last good cursor.) The gateway tries `.bak`. If that fails too, IMAP stays stopped, `/health` says why,
  and the watchdog alarms. The operator deletes the file to accept a first run.
- `timers.json` is the exception: it decides nothing about which mail is read. Unreadable, with an unreadable `.bak`,
  the timers start empty and log it: pending acks are lost, a digest may repeat, and the dead letters and UIDVALIDITYs
  already in the IMAP state are taken as seen, not alarmed again.
- A **missing** state file is a first run, which 3.2 allows in `live` mode only while no alias is live or with
  `MAIL_ALLOW_FIRST_RUN=true`.
- `STATE_DIR` must be on a disk that survives a VM restart (not the settings disk, not a tmpfs).

### 3.9 Per-company configuration (normative)

**Rule: nothing company-specific is in the code.** Mailboxes, aliases, routing rules, schedules, operator senders,
hold list, alert agents, digest and escalation settings, the AI Maestro URL, the gateway's AMP identity and the
heartbeat are configuration. Passwords, keys and tokens are secrets. A second company is configuration and secrets
only, with no code change. A test enforces this (5.4).

This change removes the built-in fallback agent name of `AMP_DEFAULT_AGENT` (unset means none) and ports none of the
bridge's built-in names (2). It also stops assuming the agent address form: a route's `agent` that contains `@` is
used as the full AMP address; a bare name (every agent name in the configuration, not only `agent`) gets today's form, `<agent>@<AMP_TENANT>.aimaestro.local`, unless
`AMP_AGENT_DOMAIN` sets another domain (for example `<agent>@acme`).

#### The gateway's AMP identity

The gateway is its own AMP agent on the company's AI Maestro (address `<name>@<org>`, for example
`email-gateway@acme`). It signs its route requests with its own key. It never holds an agent's key and never sends as
an agent. The AI Maestro URL and the identity are configuration (section 7, step 4).

#### Where each part lives

All files are on the front desk's settings disk (1). Nothing company-specific is in the image or in
`/opt/aimaestro-gateways`.

| Part | File | Secret? |
|---|---|---|
| Process settings: modes, paths, AI Maestro URL, AMP identity names, platform URL and company id | `.env` (`email-gateway/.env` read by `config.ts`, or the environment the image's init passes) | no |
| Mailboxes, aliases, routes, groups, schedules, send-as, hold, alerts, timers, caps, cut-over | `ROUTING_FILE` (`routing.yaml`) | no |
| Mailbox app passwords, Mandrill keys, the AMP API key, the platform gateway token | `CREDENTIALS_FILE` (`credentials.yaml`) | yes, mode `0600` |
| The AMP signing key | `AMP_SIGNING_KEY_FILE` (PEM) | yes, mode `0600` |

Secrets are never in `routing.yaml`, `.env`, a log line, `/health`, `/api/config`, the activity log or an AMP message.
Rotation: update the host settings file, restart the VM.

#### Environment keys (new or changed)

| Key | Default | Meaning |
|---|---|---|
| `MAIL_IMAP_MODE` | `off` | `off`, `shadow` or `live` |
| `MAIL_SMTP_MODE` | `off` | `off`, `shadow` or `live` |
| `STATE_DIR` | `./data` | state files (3.8) |
| `OUTBOUND_SOURCE` | `files` | `files` (today: the local AMP inbox folder) or `amp-pending` (3.7; required on the front desk) |
| `AMP_SIGNING_KEY_FILE` | (unset) | path of the gateway's Ed25519 private key. Unset: today's path, derived from `AMP_INBOX_DIR` |
| `AMP_AUTO_BOOTSTRAP` | `true` | `false` on the front desk: without an AMP identity the gateway refuses to start, so a restart never registers a second identity |
| `AMP_AGENT_DOMAIN` | (unset) | the domain for bare agent names; unset keeps today's `<AMP_TENANT>.aimaestro.local` |
| `AMP_MAESTRO_URL` | `http://127.0.0.1:23000` | existing; on the front desk it is the company's AI Maestro |
| `AMP_DEFAULT_AGENT` | (unset) | existing; the built-in fallback name is removed |
| `MAIL_ALLOW_FIRST_RUN` | `false` | `true` for one start to accept a first run while aliases are live (3.2) |
| `SETTINGS_READ_ONLY` | `false` | `true` on the front desk: `PATCH /api/config/routing` and `PATCH /api/config/security` answer `409` (the settings disk is rewritten at every boot, so a runtime change would be lost and is not reviewed). The reload trigger (`POST /api/config/reload`, `SIGHUP`, F170 G4) stays allowed: it applies the file on disk, it changes nothing |
| `PLATFORM_URL` | (unset) | the platform's base URL for the heartbeat, with its path prefix (3.13); unset means no heartbeat |
| `COMPANY_ID` | (unset) | the company's id on the platform; required when `PLATFORM_URL` is set |

With `MAIL_IMAP_MODE` or `MAIL_SMTP_MODE` set to `live`, a missing signing key is a configuration error: mail is never
routed unsigned, and the unsigned retry of `fetchRoute` is off for mail routes. (F001 item 3 makes this the rule for
every gateway.)

#### `routing.yaml`: the full shape

The top-level keys are `routes`, `defaults` and `imap`. Everything about mail transport, outbound and timers is under
`imap`. An unknown key anywhere is an error (it catches typos). Sizes are whole numbers of bytes.

```yaml
routes:                             # exact address (case-insensitive) -> agent
  "sales@acme.example":   { agent: acme-sales }
  "quotes@acme.example":  { agent: acme-sales }          # several aliases, one agent
  "support@acme.example":
    agent: acme-support
    urgent: true                    # 3.6
  "security@acme.example":
    agents: [acme-security, acme-counsel]   # the first owns the alias; the others get a copy (3.4)
  "billing@acme.example":
    agent: acme-finance
    from_rules:                     # optional: authenticated sender -> another agent or agents (3.4)
      - { from: "invoices@vendor.example", agent: acme-payables }
      - { from: "@bank.example",           agents: [acme-treasury, acme-finance] }
  "alerts@acme.example":
    agent: acme-ops
    urgent_rules:                   # optional (IMAP): authenticated sender + subject prefix -> priority high
      - { from: "@monitor.example", subject_prefix: "[ALERT", max_per_hour: 6 }
  # ... one entry per alias

defaults:                           # tenant -> catch-all agent
  acme: { agent: acme-desk }

imap:
  timezone: America/New_York        # IANA name; default UTC
  business_hours:                   # required if any schedule uses window: business_hours
    days: [mon, tue, wed, thu, fri]
    start: "08:00"
    end: "18:00"
  schedules:                        # name -> { every, window? }
    fast-24x7:     { every: 5m }
    slow-24x7:     { every: 30m }
    fast-business: { every: 5m,  window: business_hours }
    slow-business: { every: 30m, window: business_hours }

  hold: [acme-jobs]                 # optional: agents that get nothing for now; replayed when removed (3.4.1)

  mailboxes:                        # required if MAIL_IMAP_MODE or MAIL_SMTP_MODE is not off
    acme-desk:                      # name: letters, digits, _ and -; used in state, logs, /health, the credentials file
      tenant: acme                  # required
      host: imap.gmail.com          # required
      port: 993
      smtp: { host: smtp.gmail.com, port: 465 }   # required if any send_as uses this mailbox
      credential: acme-desk         # required; a key under mailboxes: in the credentials file
      authserv_id: mx.google.com    # whose Authentication-Results to trust (3.5); optional (G8): without it every sender is outside
      folder: INBOX                 # default INBOX
      spam: { folder: auto, mode: deliver, every: 30m }   # 3.4.3; auto = the \Junk special-use folder; mode default count
      default_agent: acme-desk      # optional: unmatched mail goes here instead of the tenant default
      operator_senders: []          # optional; added to OPERATOR_EMAILS for this mailbox
      full_body_senders: [forms@acme.example]   # optional: an authenticated sender's mail keeps its whole body (3.4)
      alerts:                       # optional (3.4.2)
        bounce: [acme-ops]
        complaint: [acme-ops, acme-postmaster]
      # optional caps, defaults shown (3.12):
      max_fetch_bytes: 26214400     # 25 MB: above it, headers only
      max_header_bytes: 262144      # 256 KB: above it, dead letter
      max_attachment_bytes: 26214400
      max_attachments: 50
      max_body_chars: 1000000       # each of the text and HTML bodies
      max_send_retries: 5           # failed deliveries before a dead letter
      max_body_timeouts: 3          # polls whose body read stalls before the mail goes out headers only
      max_spoofed_records: 5000     # spoofed-mail records kept in state (3.8)
      max_sends_per_day: 1800       # optional: SMTP sends in any 24 hours; the next is refused (0.2.18)
      groups:                       # required; exactly one has default: true
        urgent:          { schedule: fast-24x7,     aliases: [support@acme.example] }
        sales:           { schedule: fast-business, aliases: [sales@acme.example, quotes@acme.example] }
        back-office:     { schedule: slow-business, aliases: [billing@acme.example, jobs@acme.example] }
        everything-else: { schedule: slow-24x7, default: true, aliases: [] }
      live_aliases:                 # section 8; empty = nothing delivered, nothing sent by SMTP
        - { alias: support@acme.example, from_uid: 48211 }
        - { alias: sales@acme.example,   from_uid: 48390, until_uid: 48502 }   # rolled back at 48502
        - { alias: default,              from_uid: 48211 }   # the default group's unmatched mail
        - { alias: support@acme.example, folder: "[Gmail]/Spam", from_uid: 9120 }  # spam folder, mode deliver
      # folder defaults to the mailbox's folder; UIDs are per folder
    acme-hr:                        # a second mailbox of the same company, its own folder and groups
      tenant: acme
      host: imap.gmail.com
      port: 993
      credential: acme-hr
      authserv_id: mx.google.com
      folder: INBOX
      spam: { folder: auto, mode: ignore }
      groups:
        all: { schedule: slow-business, default: true, aliases: [people@acme.example] }
      live_aliases: []

  outbound:
    send_as:                        # alias -> mailbox and the agents allowed to send as it
      "sales@acme.example":   { mailbox: acme-desk, agents: [acme-sales] }
      "support@acme.example":       # from_name and signature: optional, on every mail from the alias (0.2.18)
        { mailbox: acme-desk, agents: [acme-support], from_name: "Ana from Acme", signature: "Ana · AI team member, Acme" }
    allowed_recipients: ["@acme.example", "@partner.example"]   # optional (3.7)

  timers:                           # 3.6 (being built)
    watchdog:
      ack_within: 15m
      escalate_to: [acme-desk, acme-ops]     # required
      poll_stale_after: 3           # ticks
      cursor_stuck_after: 3         # ticks
    postmaster_digest: { at: "07:30", to: acme-postmaster }
    sent_report:       { day: mon, at: "08:00", to: acme-ops }

  heartbeat:                        # optional; used only when PLATFORM_URL is set (3.13)
    every: 5m
    healthy_poll_within: 15m
```

`credentials.yaml`:

```yaml
mandrill:                           # only while a Mandrill route or tenant is configured
  api_key: "..."
  webhook_keys: { acme: "..." }
amp:
  api_key: "..."                    # the gateway's AMP API key (section 7, step 4)
platform:
  gateway_token: "..."              # the company's gateway token for the heartbeat
mailboxes:
  acme-desk: { username: desk@acme.example, app_password: "..." }
  acme-hr:   { username: people@acme.example, app_password: "..." }
```

#### Validation

One parser, `parseRouting` in `mail-config.ts` (no new dependency), checks the routing file at start and on every
reload, whatever the modes are, so a configuration is proven before it is used. Credentials are checked against the
mailboxes that need them. `live_aliases` entries are checked against state when their cursor first meets them, by the
poll itself (section 8).

- Each error names the path and the problem, for example
  `imap.mailboxes.acme-desk.groups.sales.schedule: unknown schedule "fast-biz"`. Each scope reports its first error.
- Errors come in three scopes, so one bad entry never stops more than it must:
  - **The file**: YAML that does not parse; a secret-looking key anywhere (`password`, `pass`, `passwd`, `secret`,
    `token`, `api_key`, `apikey`, `private_key`, or any `*_password`, `*_secret`, `*_token`, ...); an unknown key (a
    typo); a malformed route or default (an address that is not one address, both `agent` and `agents`, a
    `from_rules` entry that is not an address or `@domain`, a bad `urgent_rules` entry); an agent name in a route or
    default that is not letters, digits, `_` and `-`; an `imap.outbound` that is not a map, or a bad
    `allowed_recipients`. The gateway does not start with it; a reload or `PATCH /api/config/routing` keeps the routing
    in use and answers `400`.
  - **The `imap` section**: `imap` or `imap.mailboxes` that is not a map; a bad `timezone`, `business_hours`,
    schedule (a duration below `1m` or without a unit), `hold` (an agent name included), `timers` or `heartbeat`; an
    `imap.outbound.send_as` that is not a map. No mailbox starts; the Mandrill path keeps working.
  - **One mailbox**: a missing required field; a missing credential; an alias in two groups; not exactly one default
    group; an unknown schedule, or a business-hours schedule without `business_hours`; an alias with no route and no
    tenant default; unmatched mail with nowhere to go; a bad spam mode, alert key, agent name or cap; a malformed
    `live_aliases` entry, one whose alias is in no group of the mailbox, one in a folder the mailbox does not read (not
    checked when `spam.folder` is `auto`), or `until_uid` below `from_uid`. That mailbox stops, with one log line; the
    others run. A malformed `send_as` entry, or one whose mailbox is unknown or has no `smtp`, or whose `agents` list
    is empty, is left out of sending.
- **Platform errors** (`PLATFORM_URL` that is not `https://` or carries credentials, a query or a fragment, or is set
  without `COMPANY_ID` or `platform.gateway_token`) leave IMAP and SMTP running: the gateway is unhealthy (rule 1 of
  3.13), so no heartbeat goes out and the platform's alarm fires. Stopping mail for a heartbeat setting adds no
  safety. They are logged and shown in `/health` and `/api/config` by key name, never with the value.
- Environment keys: a bad `MAIL_IMAP_MODE` (for example `lve`) stops the gateway at start; a bad `MAIL_SMTP_MODE`
  turns SMTP off with a warning; a bad `OUTBOUND_SOURCE` turns outbound off.
- A reload with a file-scope error is refused and the previous configuration stays in force. A reload with only
  `imap`-scope or mailbox-scope errors is applied: what is broken stops, the rest runs. The errors are logged in
  full and shown in `/api/config` (behind `ADMIN_TOKEN`). `/health` shows only the path and an error code, never a
  value, because it has no token.
- On the front desk every change comes with a VM restart (1). The PATCH routes matter only on a host without
  `SETTINGS_READ_ONLY`. `reloadRouting` also runs from `POST /api/config/reload` (admin token) and `SIGHUP`, read-only
  or not (F170 G4): AI Maestro writes `routing.yaml` and asks for a reload. A reload refuses a file that is missing or
  empty (the routing in use is kept); writers replace the file by rename.
- `PATCH /api/config/routing` validates the whole new file with the same function, keeps every key it does not change
  (today it drops them), and refuses an invalid file with `400` and the error list.

### 3.10 Shadow mode

`MAIL_IMAP_MODE=shadow` and `MAIL_SMTP_MODE=shadow` run for at least one day before any alias goes live.

- IMAP: polls on the real schedules, classifies, routes, resolves the agents, decides spam handling. It delivers
  **nothing** (no AMP message), saves no attachment, and writes state only under `STATE_DIR/shadow/`.
- One log line per mail and target: mailbox, folder, group, UID, alias matched (or "default"), agent, copy or not,
  rule used (route, sender rule, default), held or not, trust class, sender domain, authserv-ids seen, which header the
  alias came from, size, attachment count. **No subject, no body, no full address of an outside sender.**
- SMTP: an `emailReply` for a send-as alias is checked (send-as rule, request checks, headers built) and logged, not
  sent. The agent gets `[EMAIL-FAILED]` with reason "gateway in shadow mode", so it never believes a mail went out.
- Timers: computed and logged ("would send ..."), nothing sent. The timers follow the most live transport: live when
  `MAIL_IMAP_MODE` or `MAIL_SMTP_MODE` is `live` (alarms about a mailbox still in shadow are then sent for real, which
  is wanted while it is tried), shadow when either is `shadow`, off when both are `off` (then only the sent ledger is
  pruned; a start log says so when `imap.timers` is set). Shadow IMAP delivers nothing, so the watchdog has nothing to
  watch.
- The company's current mail process keeps running; it is what the shadow log is compared with.

In `live` mode, an alias that is not in `live_aliases` is handled the same way: logged, not delivered; send-as refused
with "alias not live on the gateway".

### 3.11 Delivery to sleeping agents: what the gateway relies on

The AI Maestro side is no longer a separate future spec. AI Maestro now pulls an agent's outside AMP mail itself and
wakes the agent: the agent's host pulls its outside AMP registrations every minute and right after a wake, and
`POST /api/agents/:id/amp/fetch` makes a pull happen sooner. Mail delivered by route wakes the agent through the
existing wake paths, as today.

The gateway keeps sending one `POST /api/v1/route` per delivery, as today. It does not call the wake route or the fetch
route in this change: it knows the agent's AMP address, not its id or host. It relies on these things:

1. A `2xx` answer from `/api/v1/route` (status `delivered` or `queued`) means AI Maestro has stored the message. A
   queued message waits in AI Maestro's relay queue for at most its time-to-live (7 days by default); a full queue
   answers `429`, which the gateway treats as a failed delivery. The gateway then moves its cursor. Anything else is a failed delivery and is retried (3.2).
2. AI Maestro wakes the agent, or delivers the message when the agent's host pulls. The gateway does not check this.
   The urgent watchdog (3.6) is the check that someone acted.
3. The route request is signed with the gateway's own AMP identity (3.9), and AI Maestro checks the signature.
4. AI Maestro's own dedupe is not relied on. The gateway's dedupe (3.2) stops a repeat, except the rare one after a
   crash between AI Maestro's answer and the gateway's state save (at-least-once, 3.2).

### 3.12 Untrusted content and size limits

All inbound mail is untrusted content until 3.5 says otherwise, and even operator mail is size-capped.

- **Injection wrapping**: as today (`sanitizeEmail`): everything not from an operator is wrapped in
  `<external-content>` and scanned; a closing tag in the content is escaped.
- **Subject and display name.** Both are the sender's text. One function (`cleanHeaderText`), used by the Mandrill and
  the IMAP path alike, makes each one line: control characters (CR and LF included), line separators, bidirectional
  marks, zero-width characters and Unicode tag characters (invisible to a person, read by a model) become spaces, runs
  of spaces become one, and the text is cut to 200 characters. Both are scanned with the body. For a sender that is
  not an operator, both are also wrapped on one line,
  `<external-content source="email" field="subject" trust="none">...</external-content>` (`field="from_name"` for the
  name), in `payload.message` and in `context`. The AMP `subject` (what an inbox list shows) starts
  `[EMAIL][external]` and names the sender by address, never by display name. An operator's subject and name are
  cleaned and cut, not wrapped. The names of attachments in the message get the same cleaning.
- **Size caps** (per mailbox, defaults in 3.9):
  - A message over `max_fetch_bytes` is not fetched whole: headers only, marked `truncated`.
  - A header block over `max_header_bytes` is not parsed: the mail is dead-lettered (counted, alarmed) and the cursor
    moves on.
  - Text and HTML bodies are cut to `max_body_chars` each, marked `truncated`.
  - At most `max_attachments` attachments, each at most `max_attachment_bytes`. Extra or larger attachments are not
    saved; the message lists them as skipped (name cleaned, size).
  - The Mandrill path does not apply the per-attachment caps yet; its 25 MB request limit bounds it. Open work.
  - **AI Maestro's message limit.** AI Maestro refuses a route request whose `Content-Length` is over 1 MiB (`413
    payload_too_large`, `MAX_PAYLOAD_SIZE` in its `services/amp-service.ts`). The gateway builds each request to stay
    4 KB under that: when it is larger, the longer of the text and HTML bodies is cut inside its wrapping, with the line
    `[... cut here to fit the AI Maestro message size limit; read the whole mail in the mailbox]`, until it fits.
    `payload.message` says the body was cut and `context.email.truncated` is set. A mail is never refused for its
    size. If it still does not fit after 8 cuts or with both bodies gone (possible only with a raised
    `max_header_bytes` or very many attachments), the delivery fails with that reason and is retried and dead-lettered (3.2), with its alarm.
- **Attachment types** (`attachment-type.ts`, no new dependency, both transports): the type is read from the file's
  own bytes (the first 40 KB, and the last 256 KB for a ZIP's central directory), not from its name or the type the
  sender declared. The detected type replaces the declared one. A file goes to `quarantine/`, whatever the trust
  class, when:
  - its content is an executable (PE, ELF, Mach-O), a script (`#!`), an archive (ZIP, RAR, 7z, gzip, bzip2, xz,
    zstd, tar, CAB), a disk image (ISO, DMG, VHD), an Office file with macros (a `vbaProject.bin`, an `activeX/` part,
    Excel 4 `xl/macrosheets/`, or ODF `Basic/` or `Scripts/`), or a legacy OLE2 file (`.doc`, `.xls`, `.msi`, ...; not opened, so
    every one counts). A ZIP is an archive when its directory cannot be read in those bytes, when its end record and
    comment do not close the file, when a second end record hides in the last 64 KB (a fake directory over the real
    one), or when it holds a file with a dangerous extension. Plain Office parts named `.bin` (printer settings,
    embedded objects) are not macros; `vbaProject.bin`, `activeX/` and Excel 4 `xl/macrosheets/` are;
  - its name ends in an extension that runs, installs, mounts, unpacks or opens active content on a common desktop
    (`.exe`, `.js`, `.bat`, `.lnk`, `.iso`, `.zip`, `.docm`, `.html`, `.svg`, ...), whatever the content;
  - its declared type is one of those (`application/x-msdownload`, `application/zip`, ...);
  - the content does not match its declared type or its extension (a PNG named `invoice.pdf`, plain text declared
    `application/pdf`). A generic declared type (`application/octet-stream`) never mismatches.
  Content with no known signature (plain text, CSV, ...) keeps its declared type. Each such file is listed in the
  message with `quarantined: <reason>`, and the message counts them. The other files of the mail stay in `inbox/`.
  External mail with a flagged injection scan, and spam-folder mail, send every file to `quarantine/` as today.
- **Attachment storage**: files (and `_metadata.json`) are written with mode `0600`, folders `0700`, under
  `ATTACHMENTS_PATH/<agent name>/<inbox|quarantine>/<date>/<message>/`. Every segment, the agent segment too (it can
  contain `@`), is cleaned by `safeSegment`; a name is cut to its last 120 characters and never starts with a dot
  or takes the name `_metadata.json`; a Message-ID over 100 characters is cut and keeps a hash. Nothing is ever
  opened, run or previewed by the gateway. `ATTACHMENTS_PATH` must not be inside `ui/dist` (the gateway serves that
  folder); the loader refuses that.
- **Outbound header injection**: the request checks in 3.7.
- **Credentials**: read once at start from `CREDENTIALS_FILE`; held only in memory; never logged, never in an error
  text (errors from the mail library pass through `errLine` and are checked for the password before logging), never
  in `/health` or `/api/config`. TLS certificates are always checked; there is no "insecure TLS" switch.
- **Logs and status**: no subject, no body, no outside address in a log line, the activity log, `/health`, a timer
  message or an alarm. An attachment's name is the sender's text too: the delivery log has a count and a size only. Aliases are company addresses and may appear in logs, but not in `/health` (it has no token).

### 3.13 Monitoring

**`/health`** (the gateway's own local check, as today) gains a `mail` object:

- `healthy`: true or false, by the rule below.
- Per mailbox: `state` (`ok`, `off`, `shadow`, `config-error`, `state-error`, `login-backoff` or `stopped`); `errors`
  (path and error code only); `lastLoginOkAt`; `deadLetters24h`; `deadLettersOpen`;
  `heldOpen`; `alarmsOpen`.
- Per group and folder: `lastPollOkAt`, `cursorAgeSeconds` (time since the cursor last moved while mail was waiting; 0
  when the group is caught up), `pendingUids` (highest UID seen minus the cursor), `cursor`.
- `outbound`: `lastReadOkAt` (the AMP inbox or pending queue), `retryBacklog` and the age of the oldest retry.
- `heartbeat`: time and HTTP status of the last heartbeat.

Only mailbox, folder and group names appear; no alias, address or subject.

**Healthy** means all of these:

1. The configuration is valid: no file-level or mailbox-level error.
2. Every mailbox that is not `off` had a successful IMAP login within `heartbeat.healthy_poll_within` (default 15
   minutes). Outside business hours no group may be due, so the gateway logs in and EXAMINEs each mailbox at least
   every 5 minutes (no fetch) to keep this true.
3. Every group whose window is open polled successfully within `healthy_poll_within` or two of its own ticks, whichever
   is longer.
4. No cursor-stuck, polling-failed, mailbox-stopped or state-error alarm is open.
5. No delivery to AI Maestro has been failing for longer than `healthy_poll_within`.
6. When `MAIL_SMTP_MODE` is not `off`: the outbound reader read its inbox within `healthy_poll_within`, and no SMTP
   retry is older than 30 minutes.

A mailbox that is `off` counts as healthy; with every mailbox `off`, healthy means only rule 1.

Dead letters and held mail do not make the gateway unhealthy; they have their own alarms.

**Heartbeat.** The platform has a gateway heartbeat route, served by the company's platform (not by AI Maestro):
`POST <PLATFORM_URL>/companies/<COMPANY_ID>/gateway-heartbeat` (`PLATFORM_URL` includes the platform's own path
prefix, must be `https://`, and `COMPANY_ID` is URL-encoded), with no body and the company's gateway token as
`Authorization: Bearer`. It answers `204`; a wrong token or company id is `403`. The platform raises an alarm after
15 minutes without a beat. The exact path and rules are the platform's; the gateway only calls the route.

- The gateway sends it every `heartbeat.every` (default 5 minutes), **only while it is healthy**. The heartbeat has no
  body, so it cannot say what is wrong. Silence is the signal: an unhealthy gateway, a dead process and a dead VM all
  look the same to the platform, and all raise its alarm.
- A `403` is logged once (no token in the line) and kept in `/health`; the gateway keeps trying at the normal rate.
  Other errors are logged once per outage.
- If several gateways run on one front desk and the platform expects one beat per company, the front desk needs one
  sender that beats only when every gateway is healthy (open question 12). Until then the email gateway sends it.

**Alarms** (each one AMP message, priority `high`, to every agent in `timers.watchdog.escalate_to`; one alarm per
outage and one "recovered" message; no subject, body or outside address; with no `escalate_to` they are logged only). They need AI Maestro; the heartbeat is the
path that works when AI Maestro is down.

| Alarm | When |
|---|---|
| Polling failed | a group's last successful poll is older than `poll_stale_after` of its own ticks (counting only ticks inside its window), or a mailbox is in login backoff |
| Cursor stuck | a group has mail waiting (`pendingUids > 0`) and its cursor has not moved for `cursor_stuck_after` of its ticks |
| Dead letter | mail was dead-lettered: at most one alarm per mailbox per hour, listing up to 10 mails (folder, group, UID, Message-ID hash, reason) and counting the rest; each one is also a `[DEAD-LETTER]` log line and counted in the digest |
| Held mail dropped | the held list of an agent is full (3.4.1) |
| Outbound stalled | rule 6 of "healthy" fails |
| UIDVALIDITY changed | 3.2 |
| Mailbox stopped | a mailbox-level configuration error, a missing credential, or an unreadable state file |

### 3.14 Resources on the front desk VM

The VM has 768 MB for all its gateways.

- The email gateway's ceiling is 256 MB resident memory. It runs with `--max-old-space-size=192`.
- A message is never held whole in memory. IMAP bodies stream to `STATE_DIR/tmp/` and attachments stream to their
  folder (3.2). Bodies are capped (3.12).
- One full-message fetch at a time per process; mailboxes are polled one after another. Headers are fetched in batches
  of at most 200 UIDs.
- The Mandrill path still parses up to 25 MB in memory, as today. A front desk that uses Mandrill counts that in its
  budget; moving it to streaming is later work.
- A test checks the ceiling (5.2, case 24).

## 4. Failure modes

| Failure | Behaviour |
|---|---|
| IMAP login refused | 3 in a row: 60-minute pause, alarm, unhealthy (no heartbeat) |
| Network down | Back off; groups catch up from their cursors; stale-poll alarm if it lasts |
| AI Maestro unreachable or refuses | Cursor held, retried next poll; dead letter after 5, alarmed; heartbeat stops after `healthy_poll_within` |
| UIDVALIDITY changed | No replay; dedupe holds; logged; alarmed; in the digest |
| Message over `max_fetch_bytes` | Delivered with headers only, marked as truncated |
| Route request over AI Maestro's 1 MiB limit | The longer body is cut with a marker until it fits; never refused for its size |
| Connection dropped or a body stalled mid-fetch | The poll ends with a network backoff; not a delivery retry, never a dead letter |
| Attachment whose bytes are a dangerous type, or do not match its name or declared type | Saved in `quarantine/`, listed with the reason; the rest of the mail is delivered |
| Header unparseable or too large | Dead letter with a log line (UID only); cursor moves on |
| Alias in no group | Default group, tenant default agent |
| Agent on hold | Held record, cursor moves on; replayed when the hold lifts |
| Sender rule matches an unauthenticated sender | Rule not applied; the route's normal agent gets it; logged |
| Configuration invalid at start | The gateway does not start (file scope), IMAP and SMTP off (`imap` scope), or that mailbox off (mailbox scope); errors in the log and `/health`; no heartbeat |
| Configuration invalid on reload | File scope: refused, previous configuration stays. `imap` or mailbox scope: applied, the broken part stops |
| State file corrupt | `.bak`, else IMAP stops and alarms (never a silent first run) |
| State file missing while aliases are live | That mailbox stops and alarms until `MAIL_ALLOW_FIRST_RUN=true` |
| Gateway restarted mid-batch | Resumes from the last saved mail; dedupe stops a repeat |
| SMTP transient | Retry 1/5/15 min, then `[EMAIL-FAILED]` |
| SMTP permanent | `[EMAIL-FAILED]` at once |
| Alias not send-as in the mail provider | Gmail rewrites `From`; caught by the setup check (section 7, step 3) |
| Agent asks to send as an alias it does not own, as a company address not in `send_as`, with CR/LF in a header, or with a file or URL attachment | `[EMAIL-FAILED]`, audit line |
| No AMP signing key in live mode | Configuration error; nothing routed unsigned |
| Heartbeat refused (`403`) | Logged once; in `/health`; the platform alarms on the silence |
| Clock change or DST | Ticks recomputed from `timezone`; a missed slot fires once |
| Memory near the ceiling | Node's heap limit stops the process; the image's init restarts it; state resumes |
| Gateway process or VM dead | No heartbeat; the platform alarms after 15 minutes |

## 5. Test plan

The repo's runner is `node --test` with `tsx`; the tests follow it (open question 8).

### 5.1 Fakes

- **Fake mailbox client** implementing the same interface as the bridge's `MailboxClient` (open, fetch headers since,
  fetch message, close), for the engine and timer tests, as the bridge does.
- **Fake IMAP server**: a small scripted TCP server in the test (LOGIN, CAPABILITY, LIST with `\Junk`, EXAMINE, UID
  SEARCH, UID FETCH, LOGOUT), for the real client. It fails the test on any `STORE`, `COPY`, `MOVE`, `EXPUNGE`,
  `SELECT` or a non-PEEK fetch.
- **Fake SMTP server**: `smtp-server` (dev dependency) receiving in-process; scripted 4xx and 5xx answers.
- **Fake AI Maestro**: an HTTP server answering `/api/v1/route` (delivered, queued, 500, timeout, 403
  `invalid_signature`) and `/api/v1/messages/pending`, and recording requests.
- **Fake platform**: an HTTP server answering the heartbeat route with `204` or `403`, recording each call.
- **Fixed clock** passed in, for schedules, windows, DST, timers and the heartbeat.
- **Canary strings**: every fixture puts a unique marker in the subject (`CANARY-SUBJ`), the body (`CANARY-BODY`), the
  outside sender's address (`canary-sender@outside.example`), the mailbox password (`CANARY-SECRET`) and the gateway
  token (`CANARY-TOKEN`). The log tests search for them.

### 5.2 Cases

1. First run sets every group cursor to the highest UID and delivers nothing.
2. A group delivers only its aliases; the default group takes unmatched and Bcc mail.
3. A mail to two aliases of two agents is delivered to both; a replay to the same agent is skipped.
4. UIDVALIDITY change: no replay, new mail still delivered, dedupe holds, alarm sent.
5. AI Maestro fails on mail 2 of 3: mail 1 delivered, 2 retried next poll, 3 not skipped; dead letter after 5 with one
   dead-letter alarm.
6. Restart between mails: no repeat, no loss.
7. Business-hours group does not poll outside the window and catches up at opening; DST switch day.
8. Trust table: the bridge's 15 classification cases (`tests/trust.test.ts`), ported as fixtures (topmost header with
   our authserv-id, alignment by organisational domain, forged headers, empty `authserv_id` never trusts).
9. Spoofed mail is not delivered, leaves no subject or sender text in any message, appears as a count.
10. Spam folder `ignore`, `count`, `deliver` each do only what they say; two mailboxes with different folders keep
    separate cursors.
11. Delivered payload equals today's Mandrill payload for the same mail, plus the new fields; content security and
    quarantine apply.
12. Validation: each error in 3.9 has a fixture; each is refused with its path in the message; a file-scope error
    stops the gateway, an `imap`-scope error stops all mailboxes, a mailbox-scope error stops one; a reload with a
    file-scope error keeps the old configuration;
    `PATCH /api/config/routing` keeps the `imap` key.
13. Watchdog: urgent delivery not answered in 15 min escalates once to each agent; an `emailReply` with the matching
    `inReplyTo` clears it; nothing is escalated for a non-urgent alias.
14. Polling-failed, cursor-stuck and dead-letter alarms each fire once per outage and send one recovery message.
15. Postmaster digest and sent report: counts right, no canary anywhere in them.
16. Timer code cannot reach a mail transport (a test asserts the timer module imports neither).
17. SMTP: From is the alias; In-Reply-To and References set; send-as refused for a non-owner and for an alias not live;
    4xx retried then `[EMAIL-FAILED]`; 5xx failed at once; the retry reuses the Message-ID.
18. Mandrill send that throws now answers `[EMAIL-FAILED]`.
19. Shadow: no AMP message, no SMTP connection, no attachment written, state only under `shadow/`.
20. Corrupt state: `.bak` used; both bad: IMAP stopped and alarmed, no first run.
21. Credentials and the gateway token never appear in `/api/config`, `/health`, the activity log or the logs, also when
    login fails with an error that echoes the input.
22. Cut-over: `live_aliases` boundaries deliver exactly the UIDs inside them, per folder (`from_uid` included,
    `until_uid` not); an entry whose `from_uid` is not above the group's cursor when the cursor first meets it is
    refused (an `ALARM` log line and a `live-alias-refused` count) and delivers nothing, and is not taken later either;
    after a UIDVALIDITY change every entry of the folder is refused (section 8).
23. Outbound request checks: CR/LF in each header field and in attachment `name` and `type`, too many recipients,
    oversized attachments, an attachment with `path` or `href`, a `from` on a company domain not in `send_as`, a request
    with no envelope `from`, and a requester whose name matches but whose full address does not: each refused.
24. Memory: a 24 MB message with a 15 MB attachment (about 20 MB once encoded, under both caps) is processed with the heap limit of 3.14; the attachment on disk
    matches byte for byte; resident memory stays under the ceiling.
25. `OUTBOUND_SOURCE=amp-pending`: a request from the fake pending queue is sent and acknowledged only after it was
    processed; after a crash before the ack the queue hands it out again and it is acknowledged without a second
    send; one cut off mid-send is answered `[EMAIL-FAILED]`, not sent again.
26. No signing key with a mode `live`: configuration error; a `403 invalid_signature` is not retried unsigned for mail
    routes.
27. Routing: exact case-insensitive match (`Sales@Acme.Example` matches; `xsales@acme.example`, `sales@acme.example.org`
    and `sales+x@acme.example` do not); a display name holding an alias does not match; several aliases to one agent;
    a route with `agents: [a, b]` gives each agent one delivery, the second marked `copy`.
28. Sender rules: an authenticated sender is routed by its rule; the same `From` unauthenticated goes to the normal
    agent.
29. Hold: a held agent gets nothing while others in the group are delivered and the cursor moves; `replay` delivers the
    held mail in UID order after the hold lifts, also after a restart and after a UIDVALIDITY change (by Message-ID);
    a mail gone from the mailbox is counted.
30. Bounces and complaints: a DSN and an ARF report each send one header-only notice to the configured agents (no
    subject, no body), and the mail is still routed; a notice AI Maestro refuses is counted and never holds the
    mail; when the mail itself is retried, the notice goes with it, once.
30a. Untrusted content: a subject with CR/LF and control characters arrives as one line of at most 200 characters,
    wrapped for an outside sender, on both transports; an executable named `.pdf`, a PNG named `.pdf`, a macro Office
    file and a ZIP go to `quarantine/` on both transports; a body that would make the route request larger than 1 MiB
    arrives cut, with the marker; the delivery log has no attachment name.
30b. Connection trouble: a fake IMAP server that drops the connection, or goes silent, in the middle of a body fetch
    ends the poll without a delivery retry; the mail is delivered at the next poll.
31. Heartbeat: sent every 5 minutes while healthy, with the bearer token and no body; not sent while any healthy rule
    fails (one case per rule in 3.13); a `403` is logged once with no token in the line.
32. Missing state file: in `live` with a live alias, the mailbox stops and alarms; with no live alias, or with
    `MAIL_ALLOW_FIRST_RUN=true`, the first-run rule applies.
33. `SETTINGS_READ_ONLY=true`: both PATCH routes answer `409` and change nothing; `POST /api/config/reload` still applies the file on disk.

### 5.3 Guards and their negative controls

A guard test proves something only if it fails when the guard is gone. Each guard below has a **mutation**: a small,
named change that removes the guard. A script, `scripts/guard-mutations.mjs`, runs in CI after the normal tests. For
each row it copies `src/` to a temp folder, applies the mutation (a fixed text replacement in the named function), runs
only the named test, and fails the build if that test **passes**. If a mutation's text is not found (the code moved),
the script fails too, so the table cannot go stale quietly.

| Guard | Test (5.2) | Mutation | The test fails because |
|---|---|---|---|
| Send-as check | 17 | the send-as check returns "allowed" | the fake SMTP server receives a mail from a non-owner |
| No send-as through Mandrill | 23 | the company-domain check on Mandrill `from` is removed | the fake Mandrill endpoint receives the mail |
| Outbound attachments cannot read files | 23 | `path` is passed through to `nodemailer` | the fake SMTP server receives the file's content |
| Sender trust: our authserv-id only | 8 | `ourAuthResults` accepts any authserv-id | forged-header fixtures come out `operator` |
| Sender trust: spoofed not delivered | 9 | spoofed handled as external | the fake AI Maestro receives a delivery |
| Sender rules need authentication | 28 | the authentication check on `from_rules` is removed | the unauthenticated mail goes to the rule's agent |
| Exact alias match | 27 | the match uses `includes` instead of equality | `xsales@acme.example` is routed to the sales agent |
| Cursor survives a restart | 6, 32 | state save is skipped | the restarted run either delivers mail again or (as a first run) skips new mail; the test asserts both "no repeat" and "no loss" |
| Corrupt state is not a first run | 20 | an unreadable file returns an empty state | the run takes the first-run path and no alarm is seen |
| Held mail is not lost | 29 | the held record is not written | nothing is replayed when the hold lifts |
| EXAMINE only, nothing marked read | fake IMAP server | open with `SELECT`, or fetch `BODY[]` without PEEK | the fake IMAP server fails the test |
| No subject, body, outside address or secret in logs | 15, 19, 21 | add the subject to the per-mail log line | a canary is found in captured stdout or stderr |
| Size caps | 11, 24 | `max_fetch_bytes` and `max_attachment_bytes` read as unlimited | the oversized fixture is delivered whole |
| AI Maestro message limit | 30a | the cut-to-fit loop is skipped | the route request is over 1 MiB |
| Attachment type by content | 30a | the detected type is ignored, or the danger check is removed | the disguised file is saved in `inbox/` |
| Subject cleaning and wrapping | 30a | the subject is not cleaned, or not wrapped | a CR/LF or an unwrapped subject reaches the agent |
| Connection trouble is not a retry | 30b | the connection check before counting a retry is removed | the mail gets a retry count, or is dead-lettered |
| Dedupe | 3 | the dedupe lookup always answers "new" | the replay is delivered twice to one agent |
| Outbound header injection | 23 | the CR/LF check is removed | the fake SMTP server receives the injected header |
| Configuration validation | 12 | the validator returns no errors | the invalid fixture starts its mailbox |
| Cut-over boundary | 22 | the `from_uid` check is removed | mail below `from_uid` is delivered |
| Cut-over refusal | 22 | an entry at or below the cursor is accepted | the entry is taken with no alarm, and mail the cursor already passed is silently missed |
| Timers never send mail | 16 | the timer module imports `outbound.ts` | the import test fails |
| Signed routes only | 26 | the unsigned retry is allowed for mail routes | the fake AI Maestro receives an unsigned route |
| Heartbeat only while healthy | 31 | the healthy check returns true | the fake platform receives a beat while a mailbox is stopped |

### 5.4 A fresh company from settings alone

- **In CI.** A second fixture company, Example Co (`other.example`), with its own `routing.yaml`, `credentials.yaml`
  and `.env`: different aliases, groups, schedules, time zone, two mailboxes, a hold, a sender rule and timers. The
  test starts the real gateway process from those files only, against the fake IMAP, SMTP, AI Maestro and platform
  servers, and runs a mail in, a reply out and a heartbeat. It then does the same with the Acme fixture in the same
  build. Nothing else changes between the two runs.
- **No company in the code.** A test reads every file under `src/` and fails if it finds a fixture company's domain,
  alias, agent name or mailbox name, or the built-in agent name this change removes.
- **In the rollout.** One real test mailbox (its own provider account, not the company's) is brought up on a front desk
  VM by following section 7 word for word, before the company's shadow day. It passes when: a mail from outside
  reaches the right agent; a mail from an operator address comes out `operator`; a reply goes out with the alias as
  `From`; the platform sees the heartbeat and alarms when a mailbox is broken on purpose; and no mail in the test
  mailbox changed its `\Seen` flag. Any step that needed more than the
  checklist says is fixed in the checklist first.

## 6. Security review (a gate before shadow)

Before any front desk reads a real company mailbox, even in shadow, a security review is done and recorded in the PR
that ships the code. A reviewer who did not write the code checks each point against the code and the tests. Shadow
starts only when every point is "pass" or has an accepted, written exception.

1. Inbound mail is untrusted: wrapping and scanning for every non-operator mail, on both transports (3.12).
2. Size caps on message, headers, bodies and attachments, and the memory ceiling (3.12, 3.14), with their tests.
3. Attachment type check, quarantine rules, file mode, names, and that `ATTACHMENTS_PATH` is never served.
4. Header injection on outbound (3.7 request checks), and that the mail library gets structured fields.
5. Sender trust: our authserv-id only, alignment, spoofed handling (3.5), with the bridge's 15 cases; sender rules
   only for authenticated senders (3.4).
6. Routing: exact address match only; bounce and complaint reports treated as information only.
7. Send-as: only listed agents, only live aliases, the envelope `from` as AI Maestro verified it.
8. Credentials and the gateway token: only on the settings disk, mode `0600`, never in logs, errors, `/health`,
   `/api/config`, the activity log or AMP messages; TLS always checked.
9. AMP: routes signed with the gateway's own key, no unsigned retry for mail, auto-bootstrap off on the front desk, no
   agent's key on the front desk; send-as compares full AMP addresses.
10. Outbound attachments: no file or URL access in `nodemailer`; no send-as through Mandrill.
11. Runtime configuration writes are off on the front desk (`SETTINGS_READ_ONLY`).
12. Read-only mailbox: EXAMINE and PEEK only, checked by the fake server. Since 0.2.18 one exception, the Sent copy
    (see "Security notes, 0.2.18" below): one APPEND of the mail just sent, only from `sent-copy.ts`.
13. The guard mutation script (5.3) passes in CI.
14. `/health` carries no address, subject, secret or configuration value; the heartbeat goes over HTTPS only.
15. Dependencies added (`nodemailer`, the IMAP library, a type-detection library if one is used, `smtp-server` for
    tests): versions pinned, `npm audit` clean or exceptions written down.

### Security review gate, 2026-12-14

Reviewer: an independent agent that did not write the code. Reviewed: `email-gateway` 0.2.16 on `main` (commit
`ae6667d`), read from the code, not the CHANGELOG. Checks run: `npm test` (474 pass, 0 fail), `npx tsc --noEmit`
(clean), `npm run lint` at the repository root (0 errors, warnings only), `npm audit` (0 vulnerabilities),
`node scripts/guard-mutations.mjs` (273 of 273 guards caught; 1 Linux-only row skipped on macOS, run in CI).

**Verdict: PASS.** Points 1 to 14 passed on 0.2.16. Point 15 failed there (two dependencies were ranges) and was fixed in 0.2.17 (#46, `b063a7a`): `nodemailer` 10.6.7 and `smtp-server` 3.21.12 are now exact. Shadow may start.

| # | Result | Evidence (code, test) |
|---|---|---|
| 1 | PASS | `sanitizeEmail` wraps body, HTML, subject and display name for every non-operator (`content-security.ts:271-345`, `markHeader` 262); `deliverInbound` uses it on both transports, IMAP trust from the transport, spam folder forced external, spoofed refused (`deliver.ts:216-232`). Mandrill: sender is `plainAddress(msg.from_email)` (`inbound-email.ts:96`), empty when missing or not plain; operator trust needs SPF, DKIM and DMARC pass (`content-security.ts:62`). Tests: `deliver.test.ts` "negative control: an allowlisted sender ... stays external", "operator trust needs DMARC pass", "no from_email does not throw", "a From address with a quoted local part never reaches the agent", the neutralize cases (417-509). |
| 2 | PASS | IMAP caps `mail-config.ts:154-158` (fetch, header, attachment, count, body chars), applied in `imap-mail.ts` `readBody` and `imap-engine.ts:518-556`; 1 MiB route fit `deliver.ts:281-316`; heap `--max-old-space-size=192` (`package.json` start, `ecosystem.config.cjs`, `Dockerfile`). Mandrill per-attachment caps are open work (spec 3.12; accepted risk below). Tests: `imap-mail.test.ts` 62-160 (cut, drop, 120 MB streamed, 24 MB under 192 MB heap and 256 MB resident: passed in this run), `deliver.test.ts` 372-405, `imap-service.test.ts` 298. |
| 3 | PASS | Type by magic bytes, quarantine rules (`attachment-type.ts`, `deliver.ts:250-280`); folders `0700`, files `0600`, `wx`/`COPYFILE_EXCL` (`deliver.ts:66-109`); names through `safeSegment` and cut to 120 (`deliver.ts:76`, `safe-path.ts`); `ATTACHMENTS_PATH` inside `ui/dist` refused, links resolved (`config.ts:209`, `servedBy` 268-272). Tests: `attachment-type.test.ts`, `deliver.test.ts` 327-363 and 516-588, `config-load.test.ts` "ATTACHMENTS_PATH is never served". |
| 4 | PASS | `checkReply` refuses control characters in every header field and attachment name/type, bad addresses, caps (`outbound.ts:222-266`); nodemailer gets mapped fields only (`smtp.ts:86-107`). Tests: `outbound-smtp.test.ts` "refuses a line break in ...", "checkReply: addresses"; guard rows "header injection". |
| 5 | PASS | Topmost Authentication-Results of the mailbox's authserv-id only, RFC 8601 quoting, org-domain alignment (`imap-trust.ts:117-190`); spoofed quarantined (`imap-engine.ts:421-433`); sender rules only when authenticated: IMAP `router.ts:180`, Mandrill `router.ts:157` with `mandrillSenderAuthenticated` (DMARC required, `inbound-email.ts:90`, `server.ts:206`). Tests: `imap-trust.test.ts` bridge cases 1-15 and quoting cases, `router.test.ts` 49 and 109, `imap-engine.test.ts` 186-197 and 453, `deliver.test.ts` "the sender check for from rules needs DMARC pass too". |
| 6 | PASS | Exact alias match only (`imap-mail.ts` `matchAliases`, `router.ts` exact keys); Mandrill routes on the address it received the mail at (`inbound-email.ts:85`); bounce/complaint alerts from headers only, information only (`deliver.ts:345-390`, `imap-engine.ts:481-516`). Tests: `imap-mail.test.ts` 39, `router.test.ts` 75, `imap-engine.test.ts` 216-242, `deliver.test.ts` "routes on the address Mandrill received the mail at". |
| 7 | PASS | Listed agents by full AMP address (`outbound.ts:276-278`, 393-395), live aliases only (`outbound.ts:425`), envelope sender must be verified by AI Maestro on both intakes (`outbound.ts:674`, 843). Tests: `outbound-smtp.test.ts` 259, 270, 382; `outbound-pending.test.ts` 195; guard rows "send-as". |
| 8 | PASS | Credentials file must be `0600`, checked on the open descriptor (`config.ts:39-73`); key file mode checked when present (`config.ts:105`), a missing one refused in every mode with "not a readable Ed25519 private key" (`config.ts:228-230`); YAML errors name the line only; passwords scrubbed before logging (`imap-service.ts:243-251`, `smtp.ts:136`); `/health` and `/api/config` carry no secret (`health.ts:236`, `api/config-api.ts:39-64`); TLS always verified (`imap-client.ts:70`, `smtp.ts:49`, `heartbeat.ts:84`). Tests: `config-load.test.ts` "secret files" and "a set AMP_SIGNING_KEY_FILE that is not a usable key stops the start in every mode", `health.test.ts` 284 and 311, `outbound-smtp.test.ts` "password taken out of error text", "TLS certificate checked". |
| 9 | PASS | Every route signed (`amp-sign.ts` `signRoute`, used by `deliver.ts:321`, `outbound.ts:150`, `amp-notify.ts:29`); a refused signature is never resent unsigned (`amp-sign.ts:130-140`); live without a key refused (`config.ts:231-233`); `AMP_AUTO_BOOTSTRAP=false` and a set key file never register a new identity (`config.ts:113-122`); send-as by full address (`outbound.ts:276-278`). Tests: `amp-sign.test.ts` 167-175, `config-load.test.ts` 189-226, guard row "send-as: full AMP address". |
| 10 | PASS | `disableFileAccess`/`disableUrlAccess`, attachment keys limited to name, type, content (`smtp.ts:104-105`, `outbound.ts:252`); a send-as alias never goes through Mandrill (`outbound.ts:405`). Tests: `outbound-smtp.test.ts` 524 and 816, "no file or URL access from a request". |
| 11 | PASS | Every non-GET on `/api/config` answers 409 when read-only (`api/config-api.ts:30-35`); `SETTINGS_READ_ONLY` takes true/false only (`config.ts:275-280`). Tests: `config-api.test.ts` 84 and 112. |
| 12 | PASS | EXAMINE with a read-only check, PEEK fetches (`imap-client.ts:82-85`, 99-118); the fake server answers NO and records a violation for SELECT, STORE, MOVE, non-PEEK fetches (`__tests__/fake-imap.ts:37`, 58). Test: `imap-service.test.ts` 206 "read-only end to end". |
| 13 | PASS | 273 of 273 guard rows caught by their tests in this run; the one Linux-only row (names compared in lower case) runs in CI. CI runs it after the tests (`.github/workflows`). |
| 14 | PASS | `/health` has counts, states, mailbox and group names and config paths only (`health.ts:236-247`, `imap-service.ts:287-303`); the heartbeat is `node:https` only and `PLATFORM_URL` must be `https://` (`heartbeat.ts:84`, `mail-config.ts:613`). Tests: `health.test.ts` 284 and 311, `heartbeat.test.ts` 65 and 74. |
| 15 | PASS (0.2.17) | `imapflow`, `mailparser`, `tldts` were exact. `nodemailer` (`^10.6.7`) and `smtp-server` (`^3.21.12`) were ranges on 0.2.16, although the 0.2.14 CHANGELOG said pinned; #46 (`b063a7a`) sets both to the exact versions the lock file already held (10.6.7, 3.21.12). `npm ci` clean, `npm audit` 0 vulnerabilities. |

Since 0.2.19 (F170 G4) one non-GET is allowed when read-only: `POST /api/config/reload`, which re-reads the file on disk with the admin token and changes nothing itself (`api/config-api.ts`, registered before the 409 middleware). Tests: `config-api.test.ts` "POST /api/config/reload (G4)", `server-process.test.ts`.

The three merges asked about:

- `config.ts`, signing-key mode check (`config.ts:105`): runs only when the file exists. A missing file still stops the
  start in every mode: with an API key, at `config.ts:228-230` (before the live-mode check); without one, at
  `config.ts:116-117` (never bootstrapped over); without `AMP_AGENT_ADDRESS`, at 120-122. Test: "a set
  AMP_SIGNING_KEY_FILE that is not a usable key stops the start in every mode" (it runs in `off`; shadow and live reach
  the same line).
- `inbound-email.ts` `fromMandrill`: sender is `plainAddress(msg.from_email)` (96), trust comes from it (97), DMARC is
  required for operator trust (`content-security.ts:62`) and for from rules (`inbound-email.ts:90`, `server.ts:206`).
- `config.ts` imports and the four functions at one spot (`realish`, `servedBy`, `parseReadOnly`, `checkMaestroUrl`,
  257-302): every import is used (tsc and lint clean), no function lost its checks, each has a test
  (`config-load.test.ts` "ATTACHMENTS_PATH is never served", "AMP_MAESTRO_URL transport"; `config-api.test.ts` 112).

**Accepted risks** (each checked in the code on this date):

- The AMP subject keeps a cleaned subject (`deliver.ts:147`): an inbox list needs it; it is cleaned, cut and
  neutralized, and marked `[external]`.
- Memory is high on text-heavy mail: two 1,000,000-character bodies plus scan copies stay in memory; bounded by
  `max_body_chars`.
- An AI Maestro outage or a refused signature dead-letters mail after `max_send_retries`: the mail stays in the
  mailbox and the alarm is raised; never sent unsigned.
- A healthy mail on a flapping network can go out headers-only: any unfinished body read counts toward
  `max_body_timeouts` (`imap-engine.ts:527-556`); marked, and it stays in the mailbox.
- Cyrillic look-alike letters are not caught by the scan (NFKD does not map them); content is wrapped anyway.
- A quoted `smtp.mailfrom` does not align (`imap-trust.ts:83-86`): fails closed.
- Mandrill mail is always outside content and from rules no longer match it: Mandrill sends no DMARC result
  (`server.ts:185`), and both need DMARC pass.
- The Mandrill path has no per-attachment caps and parses up to 25 MB in memory (`server.ts:97-98`; spec 3.12, 3.14):
  open work, bounded by the request limit.
- Redirects are followed on fetches other than the pending queue (route, email index): the URL is the operator's own
  `AMP_MAESTRO_URL`.
- The `AMP_MAESTRO_URL` check reads the host name, not where DNS resolves it (`config.ts:287-302`): the host name is
  operator configuration.
- On the AI Maestro side (not this repository), the fallback queues store no verification and a mesh-forwarded sender
  counts as verified on first contact: tracked there.
- The settings API's `.env` chmod has no test (`api/config-api.ts:235`): a one-line call; off on the front desk
  (`SETTINGS_READ_ONLY`).
- `keys/private.pem` gets no mode check when `AMP_SIGNING_KEY_FILE` is unset (`amp-sign.ts:85-92`): the front desk
  sets the key file; bootstrap writes it `0600`.
- If the `imap` section fails early (before send_as is read), a send-as alias can go out through Mandrill
  (`outbound.ts:387-408`): the address must still route to the agent (`ownsAddress`).
- `imap.error` does not stop SMTP sending when it comes from `timers` or `heartbeat` (`mail-config.ts:519-528`: send_as
  is already parsed): send-as checks still apply.
- The `server.ts` webhook wiring has no test of its own: its parts (`checkWebhook`, `fromMandrill`, `resolveAgents`,
  `deliverMandrillEvent`) are tested.
- Older log lines still print a raw Host label and an error message (`server.ts:141-142`, 233-236): logs only, not agents.
- The `uidvalidity-changed`, `held-full` and open/recovered alarms have no rate limit of their own: only the
  500-message, 24-hour outbox bounds them (`timers.ts:45-46`).
- The 192 MB heap ceiling is not applied when the front desk runner runs `tsx` directly: pending a runner change.

### Security notes, 0.2.18 (Settings → Email: G6, G11 to G14)

For the next review. Each point names the code and the test that holds it.

- **A new mailbox write: the copy in Sent (G12).** After an SMTP send the gateway opens one IMAP connection, EXAMINEs
  the folder flagged `\Sent`, searches the mail's `Message-ID`, waits 5 seconds and searches again, and only when it
  is still missing APPENDs the mail as composed for the send (nodemailer's composer, no Bcc header), flagged `\Seen`.
  Nothing else is written: no flag on an existing mail, no move, copy, expunge, delete or new folder (no `\Sent`
  folder means no copy). The APPEND is a method of `SentCopyMailbox` (`sent-copy.ts`), a subclass the poll never
  builds: the poll's `ImapFlowMailbox` has no write method. A resend with the same `Message-ID` finds the copy and
  adds no second one. The step runs after the send is in the ledger and answered, from a queue (one at a time, each
  cut at 2 minutes), so a restart during it cannot send the mail twice. Accepted risks: a provider that files its own
  copy more than 5 seconds after the send gets a second copy; the result is kept in memory only (`/api/stats` shows
  `null` after a restart). A failed copy is logged without the password or addresses and never fails the send. Tests:
  `mailbox-tools.test.ts` "the Sent copy (G12)" (fake IMAP with `appendable`, violations empty, no STORE, COPY,
  MOVE, EXPUNGE, CREATE, DELETE or SELECT), `outbound-smtp.test.ts` "after a send, the Sent copy step runs once",
  guard row "G12".
- **One-shot `--test-send` (G6 c)** sends one fixed text mail from the alias to the mailbox (the login, which must be
  an address; there is no recipient flag, so it cannot mail anyone else), then reads one header block by `Message-ID` and
  runs the Sent copy step above. It is run by the operator's settings page with the mailbox password; it does not go
  through `send_as`, `live_aliases` or `allowed_recipients`, which are for agents. Every flag value is refused with a
  control character; host names must be host names; the sender name and signature go to nodemailer as structured
  fields. Tests: `mailbox-tools.test.ts` "--test-send", "refuses what could go wrong", and "refuses what could go wrong" (`--to` is unknown).
- **One-shot `--check-mailbox` (G6 a)** is read-only: EXAMINE, `BODY.PEEK[HEADER]` of at most 1000 mails, never a
  body. Its answer holds own-domain addresses and counts, authserv-ids and folder names: no subject, no outside
  address. Test: "reports folders, spam and Sent ..." (no body fetch, no outside address, no violation).
- **The password of a one-shot** is read from stdin, never a flag (flags show in the process list), and is taken out
  of every error text (`errLineWithout`). Test: "server.ts runs the command ...", "a refused password ...".
- **Sender name and signature (G13)** come from `routing.yaml` only (`send_as.<alias>.from_name`, `signature`): a
  `from_name` with any control character, or a signature with a control character other than a line break, leaves the
  alias out of `send_as`. nodemailer encodes the name; the signature is body text (HTML-escaped in an HTML body).
  The agent's `fromName` cannot replace a set `from_name`. Tests: `outbound-smtp.test.ts` G13 cases, guard rows "G13".
- **References (G11)**: an agent's `references` is checked like every header field (no control character), must be
  plain Message-IDs, at most 16 KB, and at most 20 ids reach the header. What the agent is given is filtered the same
  way. Tests: "refuses references that are not Message-IDs", "gives the agent the mail's references", guard row "G11".
- **`/api/stats` (G6 b, G12, G14)** is behind the admin token like all of `/api`. Its `mailboxes` object holds alias
  names, counts, UIDs and send times: no subject, body, sender or recipient address (the ledger's recipient domain is
  not passed on). `/health` is unchanged and still names no address. Test: `mail-stats.test.ts`.
- **Daily cap (G14)**: `max_sends_per_day` counts sent and partial SMTP sends of the last 24 hours from the sent ledger
  (lines from before 0.2.18 are matched to their mailbox through `send_as`). Accepted limit: the ledger is read on each
  send (it is pruned to 35 days). It counts mails, not recipients; a partial send counts its refused recipients;
  pre-0.2.18 lines count one recipient; `--test-send` mails are not counted. `imapBytesRead` is approximate: a body
  is counted when its read starts, and a header block over the cap counts 0. Test: "refuses the next send once the mailbox reached max_sends_per_day", guard row
  "G14".

## 7. Per-company setup checklist

One numbered procedure. Copy it into the company's setup ticket and tick each step. Replace the Acme values with the
company's. No step changes code.

1. **Decide the routing.** List every mailbox and its folders, every alias, the agent that owns it, copies, sender
   rules, its group and schedule, whether it is urgent, and which agents may send as it. Pick the postmaster,
   sent-report, escalation, bounce and complaint agents.
2. **Mailbox app passwords.** In the mail provider, for each mailbox user: turn on 2-step verification and create one
   app password for the gateway (IMAP and SMTP). Note the IMAP and SMTP hosts and ports.
3. **Send-as aliases.** In the mail provider, add each send-as alias as a "send mail as" address of its mailbox user.
   Send one test mail from each alias by hand and check the `From` the receiver sees.
4. **AMP identity and AI Maestro.** Note the URL of the company's AI Maestro. Register the front desk's email gateway
   there once, as its own AMP agent (`<name>@<org>`, for example `email-gateway@acme`), from a setup machine: start the
   gateway there once with `AMP_MAESTRO_URL`, `AMP_AGENT_NAME` and `AMP_TENANT` set and no `AMP_API_KEY`. Its
   bootstrap registers it and writes `AMP_API_KEY`, `AMP_AGENT_ADDRESS` and `AMP_TENANT` to its `.env`, and the key to
   `~/.agent-messaging/agents/<id>/keys/private.pem`. Copy those four values. Delete them from the setup machine. Check the address in the AI
   Maestro UI. Never copy an agent's key to the front desk.
5. **Platform heartbeat values.** Get the company id and the company's gateway token from the platform.
6. **Routing file.** Write `routing.yaml` with `routes`, `defaults` and the `imap` block (3.9). Set `authserv_id`
   (`mx.google.com` for Google Workspace; for another provider, read it from a received mail's headers). Leave every
   `live_aliases` empty.
7. **Secrets and settings.** Write `credentials.yaml` (mailbox app passwords, the AMP API key, the gateway token,
   Mandrill keys only if used) and the signing key file. Write `.env` with `AMP_MAESTRO_URL`, `AMP_AGENT_ADDRESS`,
   `AMP_TENANT`, `AMP_AGENT_DOMAIN` if needed, `AMP_SIGNING_KEY_FILE`, `AMP_AUTO_BOOTSTRAP=false`,
   `OUTBOUND_SOURCE=amp-pending`, `SETTINGS_READ_ONLY=true`, `CREDENTIALS_FILE`, `ROUTING_FILE`, `STATE_DIR`, `ATTACHMENTS_PATH`,
   `OPERATOR_EMAILS`, `ADMIN_TOKEN`, `PLATFORM_URL`, `COMPANY_ID`, and both modes `off`. Put all of them in the host
   settings file for the VM.
8. **Validate.** Start the VM with both modes `off`. Check the gateway's `/health`: `mail` shows each mailbox as `off`
   with no `errors` (the configuration is validated whatever the modes are). Fix any error in the host settings file
   and restart.
9. **Security review done** (section 6) for the code version on this VM. Nothing reads the real mailbox before this.
10. **Heartbeat.** Set both modes to `shadow` and restart. Check that `/health` shows `healthy: true` and a `204` for
    the last heartbeat, and that the platform shows the gateway as alive. Then break one mailbox on purpose (a wrong
    app password in the settings), restart, and check that the beats stop and the platform alarms. Put it back.
11. **Shadow.** Keep both modes `shadow` for at least one day. Compare the shadow log with the old process: the
    authserv-id seen in real mail (also on mail sent between two company addresses: if it has no
    `Authentication-Results` from our server, operators would come out `spoofed`; fix that before going live), how
    many mails fell to the default group, per-alias counts, copies and sender rules. Send one `emailReply` per send-as
    alias and check each is answered "gateway in shadow mode".
12. **Live with no aliases.** Set `MAIL_IMAP_MODE=live` with every `live_aliases` empty, restart. (`MAIL_SMTP_MODE`
    stays `shadow` until AI Maestro queues the gateway's mail, 3.7 and open question 11.) The first-run rule sets
    the live cursors. Nothing is delivered yet.
13. **Cut-over, alias by alias.** Section 8.
14. **After the last alias.** Stop the old process. Watch the first postmaster digest and the first weekly sent report.
15. **Rollback** at any point: section 8 for one alias; for everything, set both modes to `off`, restart, and turn the
    old process back on for every alias from the current highest UID.

## 8. Rollout: alias by alias

1. Merge this spec. Implement behind `MAIL_IMAP_MODE=off` and `MAIL_SMTP_MODE=off`; nothing changes for current users
   until they set them.
2. Run the fresh-company test (5.4) in CI and on the real test mailbox.
3. Set up the company with section 7, steps 1 to 12.
4. Move aliases one at a time, or in small groups from the same poll group. For each alias:
   - **Before.** The old process must be able to stop announcing one alias from a given UID. If it cannot, that is
     added to it first. Without it, the alias's agent gets every mail twice during the move.
   - **Switch.** The gateway never goes back over mail its cursor has passed. So the boundary must be a UID the
     gateway has not read yet when it restarts.
     1. Read the folder's highest UID from `/health` (the group's `cursor` plus `pendingUids`). Choose F above it,
        with a margin for mail that arrives before the restart (for example the highest UID plus 20).
     2. Add `{ alias, from_uid: F }` to `live_aliases` and restart the VM. The old process keeps running unchanged.
     3. When the group's cursor first meets the entry, the gateway takes it only if F is above the cursor. Otherwise
        it refuses the entry: one `ALARM` log line and a `live-alias-refused` count in the state (it reaches the
        alarms of 3.13 when they are built). It delivers nothing for the entry, then or later. A refused entry is not
        retried: choose a higher F, change the entry, restart.
        After a UIDVALIDITY change or a host change, every entry of the folder is refused: its UIDs count in the old
        numbering, so it needs a new entry with a new F.
        One exception: on the first run of a mailbox with no state, allowed once with `MAIL_ALLOW_FIRST_RUN=true`,
        every entry is taken whatever its F, and mail from F up to the newest UID is skipped with no alarm. Do not
        use `MAIL_ALLOW_FIRST_RUN` during a cut-over; use `IMAP_SEED_FILE` (below).
     4. Once the entry is taken (no alarm), set the old process to stop announcing the alias at UID F: it announces
        UIDs below F, the gateway UIDs from F on. Nothing is in neither. A mail at or above F that the old process
        announced before step 4 is announced twice, never lost.
     On a first start with no gateway state, `IMAP_SEED_FILE` can set the cursor to the old process's last UID instead,
     so the gateway starts where the old process stopped.
   - **Check.** Send a test mail to the alias from outside and from an operator address. Check: the agent got it, the
     trust class is right, copies and sender rules worked, the old process did not announce it, `/health` shows the
     group caught up, and an `emailReply` from the agent goes out with the alias as `From`.
   - **Rollback.** Read the current highest UID, R. Set `until_uid: R` on the alias's entry and set the old process to
     announce the alias from UID R again. Restart. The gateway delivers the alias's mail below R (`until_uid` is not
     included): if its cursor was behind R it delivers up to R as it catches up; if it was past R, mail from R on was
     already delivered and the old process starts at R, so at worst a mail is announced twice, never lost. When the group's cursor has passed R, the entry can be deleted.
   - Wait at least one business day (or one full cycle of the alias's schedule) before the next alias.
5. The urgent alias goes early, so the watchdog is proven on real mail while the old process still covers the rest.
6. The `default` entry goes last: it is the catch-all for mail that matched no alias.

## 9. Open questions

Each one is for the operator to decide. Each has a recommendation.

1. **Alias detection for Bcc mail.** Headers miss an alias that was Bcc'd. Gmail's IMAP extension can search
   `X-GM-RAW "deliveredto:<alias>"`. Use it per group on Google, or stay with headers plus the default group?
   **Recommended:** headers plus the default group first. The shadow day measures how much falls to the default group;
   add the Gmail search only if that is more than a few mails a day, as a per-mailbox option, because it is
   provider-specific.
2. **IMAP library.** Port as is with `imap` (what the bridge uses, unmaintained), or use `imapflow` (maintained) and
   port only the engine, trust and state logic? **Recommended:** `imapflow`. It is maintained, streams message bodies
   (needed for 3.14), and the engine already talks to a small `MailboxClient` interface, so only the client changes.
3. **What counts as urgent.** Per alias (`urgent: true`) only, or also by sender or by content? **Recommended:** per
   alias only. It is configuration and testable, and content rules would make a decision from untrusted text. Revisit
   after the first month's digests. **Built:** per alias, plus `urgent_rules` (3.4): an authenticated sender and a
   subject prefix, capped per hour, so a forged or flooding sender cannot raise priority without limit.
4. **The acknowledgement.** An urgent mail that needs no reply cannot be acknowledged in this change.
   **Recommended:** do not invent a payload type. First check whether AMP already defines a read or acknowledgement
   receipt and use it. If it does not, raise it in the AMP protocol repository and implement only after it is in the
   protocol. Until then the reply rule (3.6) is the only acknowledgement.
5. **Who watches the gateway.** **Recommended:** the platform, through the heartbeat (3.13). A missing beat is the only
   signal that works when the gateway, the VM or AI Maestro is down.
6. **One trust rule for both transports.** The Mandrill path trusts an operator on SPF pass and DKIM valid without
   alignment; the IMAP path uses the aligned rule. Move Mandrill to the aligned rule too? **Recommended:** yes, in its
   own small change after this one. Unaligned SPF and DKIM can pass for a look-alike domain, and one rule is easier to
   review.
   **Done in 0.2.15:** operator trust and from rules on Mandrill need a DMARC pass as well (Mandrill's webhook carries
   no alignment of its own); a Mandrill webhook with no key is refused; Mandrill logs carry no subject, flagged text or
   outside address; a send-as alias is never sent through Mandrill.
7. **Digest content.** Counts and domains only, or also sanitized subjects of spoofed or dead-lettered mail?
   **Recommended:** counts and domains only. A spoofed subject is attacker text sent to an agent; the postmaster can
   read the mail in the mailbox if needed.
8. **Test runner.** The brief said vitest; the gateway uses `node --test`. **Recommended:** keep `node --test`. It is
   what the repo and CI run, and the bridge's tests port with small changes.
9. **Many companies on one front desk.** One gateway process per company, or several companies in one process?
   **Recommended:** one company per front desk and one gateway process. The front desk is already per company, and this
   keeps one company's mail, credentials and memory apart from another's. Several mailboxes of one company are already
   supported.
10. **Retention.** 30 days of delivery keys and 35 days of sent ledger. **Recommended:** keep them. They hold no
    content, only hashes, aliases and domains. If the company's records policy asks for more, it is one setting.
11. **Outbound on the front desk.** Does a message routed to the gateway's AMP address land in AI Maestro's pending
    queue, so `OUTBOUND_SOURCE=amp-pending` sees it (3.7)? Read from the code, likely not: the gateway is not a remote
    agent there, so the message goes to a file inbox on the AI Maestro host. **Needed, not yet approved:** the gateway
    must be registered so its mail is queued. This is pending an AI Maestro change that needs its own design and
    review. It must not change delivery for a hibernated local agent (its mail must still reach its folder). The
    gateway side is built (3.7). SMTP live on a front desk waits for the AI Maestro change; IMAP inbound does not. No
    gateway-side workaround.
12. **One heartbeat for several gateways.** If the front desk runs more gateways than email and the platform expects
    one beat per company, who sends it? **Recommended:** one small sender in the front desk image that beats only when
    every configured gateway's `/health` says healthy. Until it exists, the email gateway sends the beat, because mail
    is the gateway a company cannot go live without.
