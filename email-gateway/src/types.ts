/**
 * Email Gateway - Type Definitions (AMP Protocol)
 */

import type { RoutingConfig, MailMode, MailboxCredential, PlatformConfig } from './mail-config.js';

// ---------------------------------------------------------------------------
// AMP Protocol Types
// ---------------------------------------------------------------------------

export interface AMPEnvelope {
  version: string;
  id: string;
  from: string;
  to: string;
  subject: string;
  priority: 'critical' | 'high' | 'normal' | 'low';
  timestamp: string;
  signature?: string;
  in_reply_to?: string;
  thread_id?: string;
}

export interface AMPPayload {
  type: string;
  message: string;
  context?: Record<string, any>;
  attachments?: any[];
}

export interface AMPMessage {
  envelope: AMPEnvelope;
  payload: AMPPayload;
  /** What AI Maestro's inbox writer adds: its own check of the sender's signature (files intake) */
  local?: { verification?: { state?: unknown } };
}

export interface AMPRouteRequest {
  to: string;
  subject: string;
  priority?: string;
  in_reply_to?: string;
  payload: {
    type: string;
    message: string;
    context?: Record<string, any>;
    attachments?: any[];
  };
  signature?: string;
}

export interface AMPRouteResponse {
  id: string;
  status: string;
  method?: string;
  delivered_at?: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// Gateway Config
// ---------------------------------------------------------------------------

export interface GatewayConfig {
  port: number;
  debug: boolean;
  amp: {
    apiKey: string;
    agentAddress: string;
    maestroUrl: string;
    /** AMP_DEFAULT_AGENT, shown only (start log, /api/config); null when unset */
    defaultAgent: string | null;
    tenant: string;
    inboxDir: string;
    /** AMP_SIGNING_KEY_FILE: the Ed25519 private key (PEM); unset: the bootstrap path under inboxDir */
    signingKeyFile?: string;
    /** AMP_ATTACHMENT_ORIGINS (G10): other AI Maestro hosts an agent's attachment may be fetched from */
    attachmentOrigins?: string[];
  };
  mandrill: {
    apiKey: string;
    webhookKeys: Record<string, string>;
  };
  routing: RoutingConfig;
  /** IMAP inbound transport mode (MAIL_IMAP_MODE) */
  imapMode: MailMode;
  /** Where IMAP state lives (STATE_DIR) */
  stateDir: string;
  /** MAIL_ALLOW_FIRST_RUN=true: a live mailbox with no state may take the first-run path (one start) */
  allowFirstRun: boolean;
  /** Mailbox credentials by credential name; never served by the API */
  mailboxCredentials: Record<string, MailboxCredential>;
  outbound: {
    pollIntervalMs: number;
  };
  storage: {
    attachmentsPath: string;
  };
  adminToken: string;
  /** SETTINGS_READ_ONLY: the front desk; PATCH /api/config/* answer 409 */
  settingsReadOnly: boolean;
  emailBaseDomain: string;
  /** Mandrill spam score at or above which inbound mail is dropped; null = never drop */
  spamDropScore: number | null;
  /** The platform heartbeat (PLATFORM_URL, COMPANY_ID, platform.gateway_token); unset or null: no heartbeat */
  platform?: PlatformConfig | null;
  /** Why the platform settings are refused (key name only, never a value); the gateway is then unhealthy */
  platformError?: string | null;
}


