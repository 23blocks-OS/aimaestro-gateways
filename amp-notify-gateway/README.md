# AMP Notify Gateway

Wakes AI Maestro agents when they have AMP mail at a provider, using the provider's **tenant notification
stream** ([AMP spec 16](https://github.com/agentmessaging/protocol/blob/main/spec/16-tenant-notify.md),
capability `tenant-notify:v1`).

The gateway holds one WebSocket per tenant. The provider tells it which agent has mail, never what the mail
is. The gateway then asks the AI Maestro host of that agent to pull the agent's mail now (or, for a remote
agent, to wake it), and the mail is fetched with the agent's own key. The gateway never fetches, reads or
acknowledges a message, and the calls it sends have no content.

```
AMP provider ──(tenant-notify stream)──> amp-notify-gateway ──POST /api/agents/{id}/amp/fetch──> AI Maestro
                                                                                              │
AI Maestro host or agent ─────────(GET /v1/messages/pending, the agent's own key)──────────────────┘
```

## What it does

| Event from the provider | What the gateway does |
|-------------------------|-----------------------|
| `notify.connected` | Logs the tenant and key id |
| `pending.summary` | Wakes each listed agent that it manages. If `truncated` is true, wakes every agent it manages |
| `error` `summary_unavailable` | Same as a truncated summary |
| `message.queued` | Wakes `to` if it manages that address; ignores other addresses |

Wakes are coalesced per agent: at most one wake every 10 seconds, plus one trailing wake at the end of the
10 seconds, so the last message of a burst is not lost.

| Close code | What the gateway does |
|------------|-----------------------|
| `4001` unauthorized | Stops for good. It logs `STOPPED` (and again every hour), stays running and does not reconnect. Replace the key and restart it |
| `4002` stream_limit, `4029` rate_limited | Reconnects after at least 60 seconds. If `4002` repeats and no other gateway of yours holds the key, rotate the key: someone else may hold it |
| `1008`, `1011`, network loss | Reconnects with exponential backoff and jitter, from about 1 second up to 5 minutes. The backoff resets after 60 seconds connected |

It sends `ping` every 30 seconds. With no frame from the provider for 90 seconds (noticed at the next ping, so within
120 seconds) it drops the connection and reconnects. Before each reconnect it reads `/v1/info` again, and does
not connect while the provider does not list `tenant-notify:v1`.

A wake that fails (network error, timeout, an HTTP error other than 404 or 410) is retried once, 10 seconds later.
The gateway has no slow fallback while the stream is down (spec 16.7 rule 5): a fallback could only wake every
agent on a timer. After a reconnect the summary covers what was missed.

At start it reads `/v1/info`. If the provider does not list `tenant-notify:v1`, the gateway logs that and exits
with code 2. It never sends `notify.auth` to such a provider.

## Setup

1. Ask the tenant's owner or administrator for a **notify key** (`amp_live_nk_...`, spec 16.2). A notify key
   can open the stream and do nothing else, but it shows the tenant's agent addresses and mail activity, so
   keep it as tightly as an agent key. Put it in a file that only the gateway's user can read (`chmod 600`): the
   gateway does not start when other users can read or change the key file.
2. Write the allowlist, `agents.json` (see `agents.example.json`). One entry per AMP address that this gateway
   wakes:

   ```json
   {
     "kai@acme.amp.example.com": {
       "host": "https://maestro.example.com",
       "agentId": "00000000-0000-0000-0000-000000000001",
       "accessToken": "optional"
     }
   }
   ```

   - `host` is the AI Maestro that runs the agent; `agentId` is the agent's id there.
   - `accessToken` is AI Maestro's opt-in access token (`AIMAESTRO_ACCESS_TOKEN`). Set it only when that host
     uses one. It is sent as `Authorization: Bearer ...`. AI Maestro refuses a token sent over plain HTTP from
     another machine, so use https (or a Tailscale address) for such a host. The file holds a secret when you
     set it: make it readable only by the gateway's user (`chmod 600`). With a token in it, the gateway does not
     start when other users can read or change the file.
   - Addresses are compared without regard to case.
3. Configure the environment (`cp .env.example .env`):

   | Variable | Meaning |
   |----------|---------|
   | `AMP_PROVIDER_URL` | Provider base URL, e.g. `https://api.example.com`. The stream is `wss://.../v1/ws` |
   | `AMP_NOTIFY_KEY_FILE` | File that holds the notify key (preferred) |
   | `AMP_NOTIFY_KEY` | The notify key itself, if you do not use a file |
   | `NOTIFY_AGENTS_FILE` | The allowlist, default `agents.json` |

   The key is checked against the notify key format at start, so an agent key (`amp_live_sk_...`) is refused.
   The key is never logged or printed. Use `https` for the provider and for each `host`. Plain `http` is accepted
   only for a host inside the local network (loopback, private, link-local and Tailscale ranges, `*.ts.net`,
   `*.local`, a one-label name), as spec 16.5 allows; for any other host the gateway does not start, because the
   key or a token would cross the internet unencrypted. A URL must not carry credentials, a query or a fragment.
4. Run it:

   ```bash
   npm install
   npm start                         # or: pm2 start ecosystem.config.cjs
   ```

   With Docker, mount the key file and the allowlist and set the variables to their paths in the container. The
   container runs as uid 10001, and the gateway refuses a secret file that other users can read, so give the
   files to that uid: `chown 10001 notify-key agents.json && chmod 600 notify-key agents.json`.

## What a wake does in AI Maestro

For each wake the gateway first calls `POST {host}/api/agents/{agentId}/amp/fetch` with the body `{}`. AI Maestro
answers `202` at once and pulls that agent's outside AMP mail now, then announces it through its normal paths.
This works for an agent that sleeps and for one that is already running.

| Answer from `/amp/fetch` | What the gateway does next |
|--------------------------|----------------------------|
| `202 {"scheduled": true}` | Nothing more |
| `202 {"scheduled": false}` | The host pull is off (`AIM_EXTERNAL_PULL`), or the agent is switched off or paused. Logs this once per agent per hour, then calls `/wake`, so a sleeping agent still starts |
| `400` | A remote (VM) agent: it pulls its own mail on its machine. Calls `POST {host}/api/agents/{agentId}/wake`; the VM's agent server pulls after every wake, also when the agent is already awake |
| `404` or `410` | Unknown agent: logs it, no retry |
| other error | Retried once, like a failed wake |

The gateway never sends `provider` in the body: its provider name is not always the name of the agent's
registration on the host, and an unknown name gets `404`.

AI Maestro hosts without `/amp/fetch` (before F169) answer `404`, so update the host before you use this gateway.

## Tests

```bash
npm test
```

The tests run a fake provider (a local WebSocket server) and a fake AI Maestro. They cover the summary,
truncated and unavailable summaries, `message.queued` for managed and other addresses, coalescing with the
trailing wake, `/amp/fetch` for a running agent, the `/wake` fallback for a remote agent and for `scheduled: false`
(logged once), an unknown agent, every close code, a silent connection, a provider without `tenant-notify:v1`, a key that is not
a notify key, and that neither the key nor an access token appears in the output. They also cover the security
review below: plain http outside the local network, credentials in a URL, secret file modes, control characters
from the provider in the log, and a redirect from a host.

## Security review, 2026-12-16

Reviewed: 0.1.0 on `main` (`83b45d5`), against the email-gateway review gate of 2026-12-14 where it applies. Fixed in
0.1.1. Each fix has a test that fails without it.

| # | Point | Result |
|---|-------|--------|
| 1 | Secret file modes | FIXED. The key file, and the agents file when it holds an access token, must not be readable or writable by other users; checked on the open descriptor that is read (`config.ts`). Tests: `config.test.ts` "secret file modes" |
| 2 | No secrets in logs or errors | PASS. The key is sent in the first frame only; errors name the variable, never the value; URLs with credentials are refused (FIXED, so none can reach a log line). Tests: "the notify key never appears in the log", `server.test.ts` output checks, "credentials ... not echoed" |
| 3 | https to non-local hosts | FIXED. Plain http to a provider or AI Maestro host outside the local network stopped only with a warning; now it stops the start (same rule as email-gateway). WebSocket and fetch verify TLS certificates (Node defaults; nothing turns that off). Tests: `config.test.ts` "transport" |
| 4 | Bind address / admin token | PASS (not applicable). The gateway listens on no port; it only makes outbound connections |
| 5 | Is the stream authenticated? | PASS. The gateway authenticates to the provider with the notify key and the provider is authenticated by TLS (point 3). A notification is a hint only: it carries no content, and the gateway never reads, fetches or acknowledges mail |
| 6 | Forged or replayed notification | PASS. An address wakes only if it is in `agents.json`; the host URL and agent id come only from that file, never from a frame. A replay causes at most one more content-free wake, coalesced to one per agent per 10 s |
| 7 | Notification text into a shell, URL or log | FIXED (log). No shell is used and no child process is started. The URL path is the configured agent id, `encodeURIComponent`-ed. Provider text (tenant, key id, error, close reason) reached the log with control characters, so it could forge log lines or send terminal escapes; now control characters become spaces and the text is cut (`log.ts` `oneLine`). Test: "provider text cannot forge log lines or send terminal escapes" |
| 8 | Redirects | FIXED. A wake POST followed a host's redirect to any URL it named, not only the configured host; now a redirect is an error and the wake is retried once. `GET /v1/info` no longer follows redirects either. Test: `waker.test.ts` "never follows a redirect from a host" |
| 9 | Stream drops: reconnect with backoff | PASS. Exponential backoff with jitter from about 1 s to 5 min, at least 60 s after 4002/4029, reset only after 60 s connected, stop on 4001; a silent stream is dropped after 90 s. No path reconnects without a timer. Tests: the close-code and backoff tests in `notify-client.test.ts` |
| 10 | Rate limits under a flood | PASS. At most one wake per agent per 10 s plus one trailing wake; a truncated summary wakes each managed agent once through the same limit. Tests: coalescing tests in `waker.test.ts` |
| 11 | Memory bounds | PASS, with FIXED heap cap. Per-agent state is keyed by configured addresses only, so a flood of unknown addresses stores nothing. The V8 heap is capped at 128 MB (`start.sh`, `npm start`, `Dockerfile`), which limits heap growth: an oversized text frame ends in a crash and a restart. Frame buffers live outside that heap, so this is not a cap on total memory (see accepted risks) |
| 12 | Input validation at trust boundaries | PASS. Frames: JSON only, unknown types ignored, fields type-checked. Config: addresses, agent ids, URLs and key format checked at start |
| 13 | Crash and restart | PASS. Bad config exits 1; no capability exits 2; 4001 stays running and does not reconnect (a restart would hit 4001 again); pm2 and Docker restart a crash |
| 14 | Dependencies | FIXED. Ranges are now exact versions (the versions the lock file held). No runtime dependencies; `npm audit`: 0 vulnerabilities |
| 15 | Injection through child processes | PASS (not applicable). No `child_process` in `src/` |

Accepted risks:

- Plain http is still allowed inside the local network (spec 16.5). Anyone on that network can read the key or
  forge frames; a forged frame can only cause content-free wakes of configured agents (point 6).
- The provider can send large frames; Node's WebSocket client has no message size limit of its own. The provider
  is the one in config, authenticated by TLS. The heap cap limits heap growth only: frame buffers sit outside the
  V8 heap, so set a memory limit on the container or VM to bound total memory.
- Response bodies from `/v1/info` and from AI Maestro hosts are read without a size limit (both from config, both
  under a 15 s timeout).
- Addresses are compared with JavaScript `toLowerCase`, so some non-ASCII letters (for example the Kelvin sign)
  fold to ASCII. Only the provider sends addresses, and the worst case is a content-free wake of a configured agent.
- The local-network check reads the host name, not where DNS resolves it: the host name is operator configuration.
  It counts all of 100.64.0.0/10 (Tailscale, but also carrier-grade NAT) and any one-label name as local, and it
  refuses other LAN suffixes such as `.lan` or `.internal` (use https or an address there). Same rule as email-gateway.
- Provider text in the log keeps Unicode bidi controls: they can reorder how a line displays, not add lines.
- The Docker base image is a tag, not a digest (as in the other gateways).
