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
   keep it as tightly as an agent key. Put it in a file that only the gateway's user can read.
2. Write the allowlist, `agents.json` (see `agents.example.json`). One entry per AMP address that this gateway
   wakes:

   ```json
   {
     "kai@acme.amp.example.com": {
       "host": "http://maestro.example.com:23000",
       "agentId": "00000000-0000-0000-0000-000000000001",
       "accessToken": "optional"
     }
   }
   ```

   - `host` is the AI Maestro that runs the agent; `agentId` is the agent's id there.
   - `accessToken` is AI Maestro's opt-in access token (`AIMAESTRO_ACCESS_TOKEN`). Set it only when that host
     uses one. It is sent as `Authorization: Bearer ...`. AI Maestro refuses a token sent over plain HTTP from
     another machine, so use https (or a Tailscale address) for such a host. The file holds a secret when you
     set it: make it readable only by the gateway's user.
   - Addresses are compared without regard to case.
3. Configure the environment (`cp .env.example .env`):

   | Variable | Meaning |
   |----------|---------|
   | `AMP_PROVIDER_URL` | Provider base URL, e.g. `https://api.example.com`. The stream is `wss://.../v1/ws` |
   | `AMP_NOTIFY_KEY_FILE` | File that holds the notify key (preferred) |
   | `AMP_NOTIFY_KEY` | The notify key itself, if you do not use a file |
   | `NOTIFY_AGENTS_FILE` | The allowlist, default `agents.json` |

   The key is checked against the notify key format at start, so an agent key (`amp_live_sk_...`) is refused.
   The key is never logged or printed. Use `https` for the provider; with `http` the key travels unencrypted,
   which spec 16.5 allows only inside a trusted local network (the gateway warns).
4. Run it:

   ```bash
   npm install
   npm start                         # or: pm2 start ecosystem.config.cjs
   ```

   With Docker, mount the key file and the allowlist and set the variables to their paths in the container.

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
a notify key, and that neither the key nor an access token appears in the output.
