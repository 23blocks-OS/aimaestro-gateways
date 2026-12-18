# F001 — Better authentication for every gateway

**Status:** Proposed (later work; the spec follows after the email IMAP/SMTP spec)
**Type:** Feature
**Created:** 2026-12-13

## Description

Give every gateway in this repository the same, stronger rules for who may talk to it, what it may send, and
how its own credentials are held. Six areas, below. The scope is **proposed by the platform side** as a
starting point; a separate spec will turn it into concrete changes, one gateway at a time.

The request, in the operator's words (a name is replaced for this public repository):

> "just be sure that as part of the latest and greates changes in the frontdesk we need to add better auth to
> all the gateways, but that is for later and [the platform agent] and you need to work on create the backlog
> item and the spec, etc."

## Why It's Needed

The gateways are moving onto the always-awake **front desk**: one machine per company that holds the
company's channels while its agents sleep (see
[`email-gateway/docs/IMAP-SMTP-TIMERS-SPEC.md`](../email-gateway/docs/IMAP-SMTP-TIMERS-SPEC.md)). A gateway
there holds the company's mailbox password, bot tokens and the key it uses to reach AI Maestro, and it can
send mail and chat messages as the company. Each gateway grew its own checks; some are strong, some are
missing, and no two are the same. One set of rules, applied everywhere, is easier to trust and to audit.

## Business Case

- A company hands the front desk its mailbox and its chat bots. A leaked app password or bot token, or a
  forged inbound request, acts as the company. Stronger auth lowers that risk to a revocable, scoped credential.
- Rotation without a restart and an audit of refused requests are the two things an operator asks for first
  after an incident.
- Shared rules make a new gateway cheaper to add: it implements the checklist, not its own design.

## Proposed scope, and what exists today

Read from the code on 2026-12-13. "Today" means `main` at the time of writing.

### 1. Every inbound request verified before it is parsed

Rule: a gateway that accepts inbound HTTP verifies the provider's signature or token on the raw request
before it parses the body, and does not start with verification off.

| Gateway | Inbound path today | Verification today | Gap |
|---|---|---|---|
| email (Mandrill) | HTTP webhook `POST /inbound` | HMAC-SHA1 `X-Mandrill-Signature`, timing-safe (`server.ts` `verifyMandrillSignature`); tenant checked against `ALLOWED_TENANTS` | With **no webhook key for the tenant and no signature**, the request is accepted with a warning (`server.ts`, "No webhook key configured"). The signature is checked on the body after Express parsed it, not on raw bytes. A missing signature returns 403 without an activity-log entry. |
| email (IMAP, new) | Outbound poll, no inbound port | n/a (trust from the receiving server's `Authentication-Results`) | — |
| Slack | Socket Mode (outbound WebSocket, app token) | No inbound HTTP, so no signing secret is used | Becomes a gap only if HTTP Events mode is added: then the Slack signing secret is required. |
| Discord | Gateway WebSocket (bot token) | No interactions endpoint, so no Ed25519 check | Same: required if an HTTP interactions endpoint is added. |
| Google Chat | Cloud Pub/Sub **pull** | No public endpoint, so no bearer check | Required (Google-signed bearer JWT, audience checked) if push or an HTTP endpoint is added. |
| Lark | Long connection by default | HTTP card callbacks (`LARK_CARD_CALLBACK_MODE=http`) need verification token and encrypt key, passed to the SDK's `CardActionHandler`; the gateway refuses live mode without them (`config.ts` `hasLiveCredentials`) | Confirm the SDK rejects a bad token before the gateway parses anything. |
| WhatsApp | Baileys (WhatsApp Web session) | No webhook, so no `X-Hub-Signature` | Required (`X-Hub-Signature-256`) if a WhatsApp Cloud API transport is added. |

### 2. Provider credentials: OAuth where it exists, revocable, rotated without a restart

| Gateway | Credential today | Rotation today |
|---|---|---|
| email | Mandrill API key and webhook keys in `credentials.yaml`; new: IMAP/SMTP app password (mail spec) | Restart (config is loaded once; only `routing.yaml` reloads) |
| Slack | Bot token and app token in `.env` | Restart |
| Discord | Bot token in `.env` | Restart |
| Google Chat | Service-account key file, or machine credentials (ADC) with optional impersonation, so no key file is needed on a cloud VM (`chat-client.ts`) | Short-lived Google tokens already; key file needs a restart |
| Lark | App ID and app secret; the SDK fetches short-lived tenant tokens | Restart for the secret |
| WhatsApp | Session files on disk after QR login | Re-login |

On the front desk VM, secrets reach the gateway on a settings disk written at boot; rotation is "update the host
file, restart the VM" (mail spec 3.9).

Proposed: Google Workspace mail over OAuth (XOAUTH2 for IMAP and SMTP) in place of the app password; a
credential reload signal or endpoint (behind `ADMIN_TOKEN`) so a rotated secret is used without a restart.

Email, done in 0.2.21 (F170 G1): XOAUTH2 for IMAP and SMTP with Google and Microsoft, the access token renewed by the
gateway, a rotated refresh token handed back on `TOKEN_UPDATES_FD`. The credential reload is still open.

### 3. Gateway → AI Maestro

Today: each gateway registers with AI Maestro and keeps an AMP API key in its `.env` (`amp-bootstrap.ts`), sent as
`Authorization: Bearer`. Every `POST /api/v1/route` is signed with the gateway's Ed25519 key (`amp-sign.ts`). If
AI Maestro refuses the signature, the gateway retries **unsigned** (refused too only when
`AMP_REQUIRE_SIGNATURES=1`). The default URL is plain HTTP on loopback.

Proposed: keep the AMP key and the route signature; make the unsigned retry off by default on the front desk (the
mail spec already does this for mail routes in live mode, and turns auto-registration off there);
add mutual TLS or a short-lived token in place of a long-lived key in `.env` when the gateway and AI Maestro are
on different machines (the front desk case).

### 4. Gateway → control plane

Today: nothing. No gateway talks to a control plane yet. The mail spec adds the first call: a heartbeat to the
platform with the company's gateway token as a bearer, the token read from the credentials file on the front desk's
settings disk.

Proposed: when the front desk's control plane exists, the gateway's token for it is scoped to that gateway and
company, and can be rotated without a restart.

### 5. Outbound policy: what may be sent, to whom, who approves

Today: `email-gateway/src/outbound.ts` sends any `emailReply` it finds in its AMP inbox. It does not check that the
`from` address belongs to the agent that asked, or to the company at all, and adds no AI disclosure. The chat
gateways reply in the thread they were asked from.

Proposed: a per-gateway policy file: which agent may send as which address or bot; which recipients need a human's
approval (for example, a first message to an outside person); an AI-disclosure line where the company wants one;
and a hard rule that a timer never sends to an outside person. The mail spec already applies the send-as check to
the new SMTP transport and keeps its timers internal; this item brings the same to Mandrill and to the chat gateways.

### 6. Audit of every refused request

Today: `logEvent('security', ...)` records some refusals (unknown tenant, signature mismatch) in the activity log;
others (missing signature) only go to stdout. The inbound activity entries carry the mail subject.

Proposed: one audit line for every refusal, in every gateway: time, gateway, what was refused, the reason, the
caller's identity if known. No message content, no subject, no secret.

### Already in place (keep)

- Management API: `ADMIN_TOKEN` compared timing-safe; a non-loopback bind with no token refuses to start unless
  `ALLOW_NO_ADMIN_TOKEN=true` (`bind-address.ts` `refusesToStart`, every gateway).
- Content security on inbound content: trust levels, `<external-content>` wrapping, injection pattern scan
  (`content-security.ts`, every gateway).
- Email operator trust requires SPF and DKIM to pass, not the `From` address alone.

## Implementation Plan

1. Finish and ship the email IMAP/SMTP spec first; it adds the SMTP send-as check and the app-password credential
   that this item later replaces with OAuth.
2. Write the F001 spec: one checklist, then a section per gateway with the exact change, tests and rollout.
3. Land it gateway by gateway, email first (it is the one with an inbound webhook and outbound to outside people).
4. Each change ships with a failure test: a forged or unsigned request is refused and audited.
