/**
 * AMP Notify Gateway: holds one tenant notification stream (AMP spec 16) and wakes the AI Maestro
 * agents it manages when they have mail.
 */

import { loadConfig, ConfigError } from './config.js';
import { NotifyClient, hasTenantNotify, wsUrlOf, CAPABILITY } from './notify-client.js';
import { createWaker } from './waker.js';
import { errLine } from './log.js';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error(`[config] ${err instanceof ConfigError ? err.message : errLine(err)}`);
    process.exit(1);
  }

  try {
    if (!(await hasTenantNotify(config.providerUrl))) {
      console.error(`[notify] ${config.providerUrl} does not list ${CAPABILITY} in /v1/info. This provider has no tenant notification stream; the gateway cannot run against it.`);
      process.exit(2);
    }
  } catch (err) {
    console.error(`[notify] cannot read ${config.providerUrl}/v1/info: ${errLine(err)}`);
    process.exit(1);
  }

  const wsUrl = wsUrlOf(config.providerUrl);
  if (wsUrl.startsWith('ws:')) {
    console.warn('[notify] the provider URL is not https: the notify key travels unencrypted. Use this only inside a trusted local network (spec 16.5).');
  }

  for (const [address, t] of config.agents) {
    const host = new URL(t.host).hostname;
    if (t.accessToken && t.host.startsWith('http:') && !['127.0.0.1', 'localhost', '[::1]'].includes(host)) {
      console.warn(`[config] ${address}: an access token over plain http to ${host}; AI Maestro refuses that from another machine unless it comes over Tailscale. Use https.`);
    }
  }

  const waker = createWaker({ agents: config.agents });
  const client = new NotifyClient({
    wsUrl,
    key: config.notifyKey,
    waker,
    stillCapable: () => hasTenantNotify(config.providerUrl),
    // Stay alive and disconnected: exiting would make pm2 or Docker restart us into the same 4001
    onStopped: () => {
      setInterval(() => console.error('[notify] still STOPPED after 4001 (unauthorized): replace the notify key and restart.'), 60 * 60_000);
    },
  });

  console.log(`[notify] managing ${config.agents.size} agent(s); connecting to ${wsUrl}`);
  client.start();

  const shutdown = () => {
    client.stop();
    waker.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
