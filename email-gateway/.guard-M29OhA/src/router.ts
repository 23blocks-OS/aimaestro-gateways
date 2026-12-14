/**
 * Email→Agent Routing (AMP Protocol)
 *
 * Resolves an inbound email address to an AMP agent address.
 *
 * Lookup order:
 * 1. AI Maestro email index (GET /api/agents/email-index) - centralized identity
 * 2. Local routing.yaml fallback (exact address, then tenant default)
 * 3. null (unroutable)
 */

import type { GatewayConfig } from './types.js';

export interface RouteResult {
  agentAddress: string;
  /** The agent's name (the part before @): what the hold list and attachment folders use */
  agentName: string;
  displayName: string;
  matchType: 'email-index' | 'exact' | 'default' | 'from-rule' | 'mailbox-default';
  /** The alias is marked urgent in routing.yaml */
  urgent?: boolean;
  /** One of several agents of the route: context.email.copy */
  copy?: boolean;
  /** A sender rule matched the From address, but the sender was not authenticated, so it was not applied */
  fromRuleSkipped?: boolean;
}

interface EmailIndexEntry {
  agentId: string;
  agentName: string;
  address?: string;
  displayName: string;
  primary: boolean;
}

type EmailIndex = Record<string, EmailIndexEntry>;

// Cached email index
let cachedIndex: EmailIndex | null = null;
let cacheTimestamp = 0;
let cachedUrl = '';
const CACHE_TTL_MS = 60_000;

/**
 * Build an AMP address from an agent name.
 */
export function buildAddress(agentName: string, tenant: string): string {
  return `${agentName}@${tenant}.aimaestro.local`;
}

/**
 * Fetch the email index from AI Maestro, with caching.
 */
export async function fetchEmailIndex(config: GatewayConfig): Promise<EmailIndex> {
  const now = Date.now();
  if (cachedIndex && cachedUrl === config.amp.maestroUrl && (now - cacheTimestamp) < CACHE_TTL_MS) {
    return cachedIndex;
  }

  const response = await fetch(`${config.amp.maestroUrl}/api/agents/email-index`, {
    signal: AbortSignal.timeout(5000),
  });

  if (!response.ok) {
    throw new Error(`email-index returned ${response.status}`);
  }

  cachedIndex = await response.json() as EmailIndex;
  cacheTimestamp = now;
  cachedUrl = config.amp.maestroUrl;
  return cachedIndex;
}

/**
 * Resolve an email address to an AMP agent address.
 */
export async function resolveRoute(
  toEmail: string,
  tenant: string,
  config: GatewayConfig
): Promise<RouteResult | null> {
  const emailLower = toEmail.toLowerCase();

  // 1. AI Maestro email index (centralized identity)
  try {
    const index = await fetchEmailIndex(config);
    const entry = index[emailLower];
    if (entry) {
      const address = entry.address || buildAddress(entry.agentName, config.amp.tenant);
      return {
        agentAddress: address,
        agentName: entry.agentName,
        displayName: entry.displayName || entry.agentName,
        matchType: 'email-index',
      };
    }
  } catch (err) {
    console.warn(`[ROUTER] email-index unavailable, using local fallback:`, (err as Error).message);
  }

  // 2. Local fallback: exact address match
  const exactMatch = config.routing.routes[emailLower];
  if (exactMatch) {
    return {
      agentAddress: buildAddress(exactMatch.agent, config.amp.tenant),
      agentName: exactMatch.agent,
      displayName: exactMatch.agent,
      matchType: 'exact',
    };
  }

  // 3. Local fallback: tenant default (catch-all)
  const tenantDefault = config.routing.defaults[tenant];
  if (tenantDefault) {
    return {
      agentAddress: buildAddress(tenantDefault.agent, config.amp.tenant),
      agentName: tenantDefault.agent,
      displayName: tenantDefault.agent,
      matchType: 'default',
    };
  }

  // 4. Unroutable
  return null;
}

/** An address matches "@domain" (exactly that domain) or the exact address; case-insensitive. */
export function senderMatches(address: string, pattern: string): boolean {
  const a = address.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(a)) return false;
  return pattern.startsWith('@') ? a.slice(a.lastIndexOf('@')) === pattern : a === pattern;
}

function local(agent: string, matchType: RouteResult['matchType'], config: GatewayConfig, urgent: boolean): RouteResult {
  return { agentAddress: buildAddress(agent, config.amp.tenant), agentName: agent, displayName: agent, matchType, urgent };
}

/**
 * Every agent a mail to `alias` from `fromAddress` goes to, in this order:
 *   1. a from_rule of the alias's route that matches the sender, only when the receiving server
 *      authenticated the sender (spec 3.4: otherwise anyone picks the agent by writing a From)
 *   2. the route's `agents` list when it names more than one (a copy to each)
 *   3. resolveRoute: AI Maestro's email index, the route's agent, the tenant default
 * Empty when nothing routes it.
 */
export async function resolveAgents(
  alias: string,
  fromAddress: string,
  tenant: string,
  config: GatewayConfig,
  senderAuthenticated: boolean,
): Promise<RouteResult[]> {
  const key = alias.trim().toLowerCase();
  const route = config.routing.routes[key];
  const urgent = route?.urgent === true;
  const rule = route?.fromRules.find((r) => senderMatches(fromAddress, r.from));
  if (rule && senderAuthenticated) return rule.agents.map((a, i) => ({ ...local(a, 'from-rule', config, urgent), ...(i > 0 ? { copy: true } : {}) }));
  const skipped = rule ? { fromRuleSkipped: true } : {};
  if (route && route.agents.length > 1) return route.agents.map((a, i) => ({ ...local(a, 'exact', config, urgent), ...(i > 0 ? { copy: true } : {}), ...skipped }));
  const one = await resolveRoute(key, tenant, config);
  return one ? [{ ...one, urgent, ...skipped }] : [];
}

/**
 * IMAP routing (spec 3.4 step 2): a routes entry is the authority (copies, sender rules, urgent). An alias with no
 * route uses AI Maestro's email index; if the index cannot be reached this throws, so the mail is retried rather
 * than sent to the tenant default. An alias the index does not know goes to the tenant default.
 */
export async function resolveImapAgents(
  alias: string,
  fromAddress: string,
  tenant: string,
  config: GatewayConfig,
  senderAuthenticated: boolean,
): Promise<RouteResult[]> {
  const key = alias.trim().toLowerCase();
  const route = config.routing.routes[key];
  if (route) {
    const rule = route.fromRules.find((r) => senderMatches(fromAddress, r.from));
    const byRule = !!rule && senderAuthenticated;
    const skipped = rule && !senderAuthenticated ? { fromRuleSkipped: true } : {};
    return (byRule ? rule!.agents : route.agents).map((a, i) => ({
      ...local(a, byRule ? 'from-rule' : 'exact', config, route.urgent), ...(i > 0 ? { copy: true } : {}), ...skipped,
    }));
  }
  const entry = (await fetchEmailIndex(config))[key];
  if (entry) {
    return [{ agentAddress: entry.address || buildAddress(entry.agentName, config.amp.tenant), agentName: entry.agentName, displayName: entry.displayName || entry.agentName, matchType: 'email-index' }];
  }
  const d = config.routing.defaults[tenant];
  return d ? [local(d.agent, 'default', config, false)] : [];
}
