/**
 * AI Maestro - Email Gateway (AMP Protocol)
 *
 * Receives Mandrill inbound webhooks and routes emails to AI Maestro agents
 * via AMP protocol. Polls filesystem inbox for outbound email requests and
 * sends via Mandrill API. Serves management UI as a static SPA.
 *
 * URL pattern: https://email.{tenant}.{EMAIL_BASE_DOMAIN}/inbound
 */

import { errLine, clip } from './log-hygiene.js';
import express, { Request, Response, NextFunction } from 'express';
import { timingSafeEqual } from 'crypto';
import path from 'path';
import { loadConfig, reloadRouting, UI_DIST_PATH } from './config.js';
import { resolveBindAddress, formatHttpUrl, exposureWarning, refusesToStart } from './bind-address.js';
import { resolveAgents } from './router.js';
import { deliverInbound, deliverMandrillEvent } from './deliver.js';
import { domainOf, fromMandrill, mandrillRecipient, mandrillSenderAuthenticated } from './inbound-email.js';
import { ImapService } from './imap-service.js';
import { startOutboundPoller, outboundStatus, setSentListener } from './outbound.js';
import { Timers, timersMode } from './timers.js';
import { healthBody, mailHealth, type HealthInput } from './health.js';
import { FailureTracker } from './failure-tracker.js';
import { Heartbeat, beatIfHealthy } from './heartbeat.js';
import { HEARTBEAT_DEFAULTS } from './mail-config.js';
import { smtpMode } from './smtp.js';
import { loadSecurityConfig, type SecurityConfig, type EmailAuthResult } from './content-security.js';
import { logEvent } from './api/activity-log.js';
import { spamSignals, shouldDropSpam, InboundDedupStore, checkWebhook } from './inbound-guard.js';
import { createConfigRouter } from './api/config-api.js';
import { createActivityRouter } from './api/activity-api.js';
import { createStatsRouter } from './api/stats-api.js';
import type { GatewayConfig } from './types.js';
import { isToolCommand, runTool } from './mailbox-tools.js';
import { runValidateRouting } from './validate-routing-cli.js';


function authMiddleware(adminToken: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!adminToken) {
      console.warn('[AUTH] No ADMIN_TOKEN configured - API access is unrestricted');
      return next();
    }
    const auth = req.headers.authorization || '';
    const expected = `Bearer ${adminToken}`;
    if (auth.length === expected.length && timingSafeEqual(Buffer.from(auth), Buffer.from(expected))) {
      return next();
    }
    res.status(401).json({ error: 'Unauthorized' });
  };
}

function extractTenant(hostname: string): string {
  const parts = hostname.split('.');
  if (parts.length >= 3) {
    return parts[1];
  }
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Main entry point (async for config loading)
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // Load config (async — may trigger AMP auto-registration)
  let configLoaded: GatewayConfig;
  let secConfigLoaded: SecurityConfig;
  try {
    configLoaded = await loadConfig();
    secConfigLoaded = loadSecurityConfig();
  } catch (err) {
    // The message only: a stack or a parser error object could carry a line of the credentials file
    console.error(`[FATAL] Failed to load config: ${(err as Error)?.message ?? String(err)}`);
    process.exit(1);
  }

  // Assign to module-level vars for use in handlers
  config = configLoaded;
  securityConfig = secConfigLoaded;
  inboundDedup = new InboundDedupStore(path.join(config.storage.attachmentsPath, '.inbound-dedup.json'));

  imapService = config.imapMode === 'off' ? null : new ImapService({
    config: configLoaded,
    securityConfig: () => securityConfig,
    seedFile: process.env.IMAP_SEED_FILE,
    onDelivered: (email, target, result) => timers?.recordDelivery(email, target, result),
  });
  // Timers and alarms (spec 3.6, 3.13): live if either mail transport is live, shadow if either is shadow
  const tMode = timersMode(config.imapMode, smtpMode());
  timers = new Timers({ config, mode: tMode, health: healthInput });
  if (tMode === 'off' && config.routing.timers) console.warn('[TIMERS] imap.timers is set but MAIL_IMAP_MODE and MAIL_SMTP_MODE are off: no watchdog, alarm, digest or report runs');
  setSentListener((agent, inReplyTo) => timers?.onSent(agent, inReplyTo));

  const ALLOWED_TENANTS = new Set(Object.keys(config.mandrill.webhookKeys));

  const app = express();
  app.use(express.urlencoded({ extended: true, limit: '25mb' }));
  app.use(express.json({ limit: '25mb' }));

  app.use((req, res, next) => {
    // Method/path/status only, logged when the response finishes. Health
    // checks and tunnel scans are not worth a line each.
    if (req.path !== '/health') {
      res.on('finish', () => {
        console.log(`${req.method} ${req.path} ${res.statusCode}`);
      });
    }
    next();
  });

  // Management API routes
  app.use('/api', authMiddleware(config.adminToken));

  app.use('/api/config', createConfigRouter(
    () => config,
    () => securityConfig,
    (newConfig) => { securityConfig = newConfig; },
    config.adminToken
  ));

  app.use('/api/activity', createActivityRouter());
  app.use('/api/stats', createStatsRouter(() => config, () => imapService?.status() ?? null));

  // Health check
  app.get('/health', (req: Request, res: Response) => {
    res.json(healthBody(config, imapService ? imapService.health() : { mode: 'off' }, mailHealth(healthInput())));
  });

  // Mandrill webhook validation
  app.head('/inbound', (req: Request, res: Response) => {
    const tenant = extractTenant(req.hostname);
    console.log(`[VALIDATION] Mandrill validating webhook for tenant: ${tenant}`);
    res.status(200).end();
  });

  // Mandrill inbound webhook
  app.post('/inbound', async (req: Request, res: Response) => {
    const tenant = extractTenant(req.hostname);

    if (!ALLOWED_TENANTS.has(tenant)) {
      console.log(`[SECURITY] Rejected unknown tenant: ${tenant}`);
      logEvent('security', `Rejected unknown tenant: ${tenant}`, { tenant });
      return res.status(403).json({ error: 'Unknown tenant' });
    }

    try {
      const eventsRaw = req.body.mandrill_events;

      if (!eventsRaw) {
        console.log(`[${tenant}] Validation ping (no mandrill_events) - returning 200`);
        return res.status(200).json({ received: true, events: 0 });
      }

      // Verify Mandrill signature
      const signature = req.headers['x-mandrill-signature'] as string;
      const webhookKey = config.mandrill.webhookKeys[tenant];
      const webhookUrl = `https://email.${tenant}.${config.emailBaseDomain}/inbound`;

      const check = checkWebhook(webhookKey, webhookUrl, req.body, signature);
      if (check !== 'ok') {
        // No key (an empty one too), no signature or a wrong one: never taken unchecked
        console.warn(`[SECURITY] Webhook refused for tenant ${tenant}: ${check}`);
        logEvent('security', `Webhook refused for tenant ${tenant}: ${check}`, { tenant });
        return res.status(403).json({ error: check === 'bad signature' ? 'Invalid webhook signature' : check === 'no signature' ? 'Missing webhook signature' : 'Webhook not configured' });
      }
      console.log(`[${tenant}] Signature verified`);

      const events = JSON.parse(eventsRaw);
      console.log(`[${tenant}] Received ${events.length} email event(s)`);

      let routed = 0;
      let unroutable = 0;
      let dropped = 0;
      let duplicates = 0;

      for (const event of events) {
        if (event.event !== 'inbound') continue;

        const msg = event.msg;
        const toEmail = mandrillRecipient(msg);

        const authResult: EmailAuthResult = {
          spf: msg.spf?.result || 'none',
          dkim: msg.dkim?.valid !== undefined ? { valid: !!msg.dkim.valid } : undefined,
          dmarc: msg.dmarc?.result || 'none',
        };

        console.log(`[${tenant}] Email received: ${domainOf(String(msg.from_email ?? ''))} -> ${clip(toEmail, 80)} (SPF=${authResult.spf}, DKIM=${authResult.dkim?.valid ?? 'none'}, DMARC=${authResult.dmarc})`);

        const { spam_score: spamScore } = spamSignals(msg, authResult);
        if (shouldDropSpam(spamScore, config.spamDropScore)) {
          console.log(`  [SECURITY] Dropped spam (score ${spamScore} >= ${config.spamDropScore}) from ${domainOf(String(msg.from_email ?? ''))}`);
          logEvent('security', `Dropped spam (score ${spamScore}) from ${domainOf(String(msg.from_email ?? ''))}`, {
            from: domainOf(String(msg.from_email ?? '')),
            to: toEmail,
            tenant,
            error: `spam_score ${spamScore} >= ${config.spamDropScore}`,
          });
          dropped++;
          continue;
        }

        // Mandrill's SPF and DKIM results are not aligned with the From address (any domain can pass its own):
        // a from rule needs a DMARC pass, as operator trust does (content-security resolveTrust)
        const email = fromMandrill(msg, tenant, toEmail, authResult, securityConfig);
        const targets = await resolveAgents(toEmail, email.from, tenant, config, mandrillSenderAuthenticated(authResult));

        if (targets.length > 0) {
          const r = await deliverMandrillEvent(typeof event._id === 'string' ? event._id : '', email, targets, inboundDedup,
            async (route) => {
              const out = await mandrillDelivery.track(Date.now, () => deliverInbound(email, route, { config, securityConfig }));
              timers?.recordDelivery(email, route, out);
              return out;
            });
          duplicates += r.duplicates;
          if (r.delivered > 0 && r.failed === 0) routed++;
        } else {
          console.log(`  No route found for ${toEmail}`);
          unroutable++;
          logEvent('error', `No route found for ${toEmail}`, {
            from: domainOf(email.from),
            to: toEmail,
            tenant,
            error: 'unroutable',
          });
        }
      }

      console.log(`[${tenant}] Processed: ${routed} routed, ${unroutable} unroutable, ${dropped} dropped, ${duplicates} duplicates`);
      res.status(200).json({ received: true, events: events.length, routed, unroutable, dropped, duplicates });

    } catch (error) {
      console.error(`[${tenant}] Error processing webhook: ${errLine(error)}`);
      logEvent('error', `Webhook processing error for tenant ${tenant}`, {
        tenant,
        error: (error as Error).message,
      });
      res.status(200).json({ received: true, error: 'Processing error' });
    }
  });

  // Static file serving (UI)
  const uiDistPath = UI_DIST_PATH;
  app.use(express.static(uiDistPath));

  app.get('*', (req: Request, res: Response) => {
    if (req.path.startsWith('/api/') || req.path === '/inbound' || req.path === '/health') {
      return res.status(404).json({ error: 'Not found' });
    }
    res.sendFile(path.join(uiDistPath, 'index.html'), (err) => {
      if (err) {
        res.status(200).send(`
          <html>
            <body style="font-family: system-ui; background: #0a0a0a; color: #e5e5e5; padding: 40px;">
              <h1>AI Maestro - Email Gateway (AMP)</h1>
              <p>The management UI has not been built yet.</p>
              <p>Run <code>cd ui && npm install && npm run build</code> to build it.</p>
              <p>API endpoints are available at <a href="/api/config" style="color: #60a5fa">/api/config</a></p>
            </body>
          </html>
        `);
      }
    });
  });

  // Start server
  const bindAddress = resolveBindAddress();
  const exposure = exposureWarning(bindAddress, config.adminToken);
  if (refusesToStart(bindAddress, config.adminToken)) {
    console.error(`\n!!! ${exposure}\nNot starting. Set ADMIN_TOKEN, or bind to 127.0.0.1, or set ALLOW_NO_ADMIN_TOKEN=true if the port is published to loopback only.\n`);
    process.exit(1);
  }
  if (exposure) console.warn(`\n!!! ${exposure}\n`);

  const server = app.listen(config.port, bindAddress, () => {
    const tenantList = Array.from(ALLOWED_TENANTS).join(', ');

    console.log('========================================');
    console.log('AI Maestro - Email Gateway (AMP)');
    console.log('========================================');
    console.log(`Bind: ${formatHttpUrl(bindAddress, config.port)}`);
    console.log(`Protocol: AMP`);
    console.log(`Agent: ${config.amp.agentAddress}`);
    console.log(`Default agent: ${config.amp.defaultAgent ?? '(none: routing.yaml defaults decide)'}`);
    console.log(`Tenant: ${config.amp.tenant}`);
    console.log(`Maestro: ${config.amp.maestroUrl}`);
    console.log(`Inbox: ${config.amp.inboxDir}`);
    console.log(`Tenants: ${tenantList}`);
    console.log(`Webhook keys: ${Object.keys(config.mandrill.webhookKeys).length}`);
    console.log(`Routes: ${Object.keys(config.routing.routes).length} explicit, ${Object.keys(config.routing.defaults).length} defaults`);
    console.log(`Outbound poll: ${config.outbound.pollIntervalMs}ms`);
    console.log(`Security: ${securityConfig.operatorEmails.length} operator email(s) whitelisted`);
    console.log(`Debug: ${config.debug}`);
    console.log('');
    console.log('Endpoints:');
    console.log('  GET  /health        - Health check');
    console.log('  HEAD /inbound       - Mandrill validation');
    console.log('  POST /inbound       - Mandrill webhook');
    console.log('  GET  /api/config    - Gateway config');
    console.log('  GET  /api/stats     - Gateway metrics');
    console.log('  GET  /api/activity  - Activity log');
    console.log('  GET  /              - Management UI');
    console.log('========================================');
    console.log('');
    console.log('Gateway ready! (AMP Protocol)');
  });

  // Start outbound poller
  // With neither Mandrill nor SMTP there is no way out: leave the requests waiting instead of failing every one
  const stopPoller = config.mandrill.apiKey || smtpMode() !== 'off'
    ? startOutboundPoller(config)
    : (console.warn('[OUTBOUND] No Mandrill key and MAIL_SMTP_MODE=off: outbound replies are not polled (they wait in the AMP inbox)'), () => {});

  // IMAP inbound transport (MAIL_IMAP_MODE=shadow|live; off by default)
  const stopImap = imapService ? imapService.start() : () => {};

  // Monitoring (spec 3.13): the platform heartbeat goes out only while the gateway is healthy
  const heartbeat = config.platform
    ? new Heartbeat({ platform: config.platform, everyMs: config.routing.heartbeat?.everyMs ?? HEARTBEAT_DEFAULTS.everyMs })
    : null;
  heartbeatRef = heartbeat;
  if (heartbeat) console.log(`[HEARTBEAT] Every ${(config.routing.heartbeat?.everyMs ?? HEARTBEAT_DEFAULTS.everyMs) / 60_000} min while healthy`);
  const monitorTick = () => {
    if (heartbeat) void beatIfHealthy(heartbeat, healthInput()).catch((err) => console.error(`[HEARTBEAT] ${errLine(err)}`));
    if (timers) {
      timers.noteHeartbeat(heartbeat?.last ?? null);
      void timers.tick();
    }
  };
  const monitorTimer = setInterval(monitorTick, MONITOR_TICK_MS);
  monitorTimer.unref?.();
  setTimeout(monitorTick, 15_000).unref?.();

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    console.log(`\n[SHUTDOWN] Received ${signal}, shutting down...`);
    stopPoller();
    stopImap();
    clearInterval(monitorTimer);
    server.close(() => {
      console.log('[SHUTDOWN] HTTP server closed');
      process.exit(0);
    });
    setTimeout(() => {
      console.error('[SHUTDOWN] Forced exit after timeout');
      process.exit(1);
    }, 10000);
  };

  // A SIGHUP that came while the config was loading is applied now
  started = true;
  if (sighupPending) reloadOnSighup();
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// Module-level config refs (set in main())
let config: GatewayConfig;
let securityConfig: SecurityConfig;
let inboundDedup: InboundDedupStore;
let imapService: ImapService | null = null;
let timers: Timers | null = null;
/** Mandrill deliveries to AI Maestro failing (health rule 5) */
const mandrillDelivery = new FailureTracker();
let heartbeatRef: Heartbeat | null = null;
const startedAt = Date.now();
const MONITOR_TICK_MS = 30_000;

/** What /health and the heartbeat judge the gateway by (spec 3.13) */
function healthInput(): HealthInput {
  return {
    now: Date.now(),
    config,
    smtpMode: smtpMode(),
    imap: imapService ? imapService.status() : null,
    outbound: outboundStatus(),
    mandrillFailing: mandrillDelivery.snapshot(),
    heartbeat: heartbeatRef?.last ? { at: heartbeatRef.last.at, status: heartbeatRef.last.status } : null,
    startedAt,
  };
}

/** G4: SIGHUP re-reads routing.yaml (allowed when read-only); a refused file keeps the routing in use */
function reloadOnSighup(): void {
  sighupPending = false;
  try {
    reloadRouting(config);
  } catch (err) {
    console.error(`[CONFIG] Reload on SIGHUP refused, the routing in use is kept: ${(err as Error)?.message ?? String(err)}`);
  }
}
let sighupPending = false;
let started = false;

// One-shot commands (--check-mailbox, --test-send; --validate-routing) run without the server and exit
if (isToolCommand(process.argv.slice(2))) {
  void runTool(process.argv.slice(2));
} else if (process.argv[2] === '--validate-routing') {
  // G3: check a routing file and exit; no server, no config load
  const { code, out } = runValidateRouting(process.argv.slice(3));
  process.stdout.write(`${out}\n`);
  process.exitCode = code;
} else {
  // Registered before the config loads: SIGHUP's default action ends the process, and the parent may save settings
  // (and signal) right after the start. Until the server is up it is only noted.
  process.on('SIGHUP', () => { if (started) reloadOnSighup(); else sighupPending = true; });
  main().catch((err) => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
}
