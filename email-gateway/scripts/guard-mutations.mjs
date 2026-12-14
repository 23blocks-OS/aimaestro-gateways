#!/usr/bin/env node
/**
 * Guard mutations (spec IMAP-SMTP-TIMERS-SPEC.md 5.3).
 *
 * A guard test proves something only if it fails when the guard is gone. For each row: copy src/ to a temp folder,
 * remove the guard with a fixed text replacement, run only the named test, and fail if that test still passes.
 * A mutation whose text is not found exactly once fails too, so the table cannot go stale quietly.
 * Add a row for every new guard.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const OUT = '__tests__/outbound-smtp.test.ts';
const PEND = '__tests__/outbound-pending.test.ts';
const ENG = '__tests__/imap-engine.test.ts';
const SVC = '__tests__/imap-service.test.ts';
const STATE = '__tests__/imap-state.test.ts';
const MAIL = '__tests__/imap-mail.test.ts';
const TRUST = '__tests__/imap-trust.test.ts';
const SCHED = '__tests__/imap-schedule.test.ts';
const ROUTER = '__tests__/router.test.ts';
const DELIVER = '__tests__/deliver.test.ts';
const rows = [
  // [guard, file under src/, text, replacement, test file under src/, test name pattern]
  ['send-as: agent must be in the alias agents', 'outbound.ts',
    '? sendAs.agents.some(a => isAgent(sender, a, config.amp.tenant))', '? true',
    OUT, 'refuses an agent that is not in the alias agents'],
  ['send-as: full AMP address, never the local part', 'outbound.ts',
    'return sender.toLowerCase() === buildAddress(agent, tenant).toLowerCase();', "return sender.toLowerCase().split('@')[0] === agent.toLowerCase();",
    OUT, 'refuses an agent that is not in the alias agents'],
  ['company address must be a send_as alias', 'outbound.ts',
    'if (!sendAs && companyDomains(config).has(domainOf(alias))) {', 'if (false) {',
    OUT, 'company address that is not a send_as alias'],
  ['attachment fields limited to name, type, content', 'outbound.ts',
    "if (Object.keys(a).some(k => k !== 'name' && k !== 'type' && k !== 'content')) return", 'if (false) return',
    OUT, 'checkReply: addresses'],
  ['send-as: Mandrill from must route to the agent', 'outbound.ts',
    ': await ownsAddress(config, sender, alias);', ': true;',
    OUT, 'refuses an address routed to another agent'],
  ['send-as: alias must be live', 'outbound.ts',
    'if (!mailbox.liveAliases.some(l => l.alias === alias && l.untilUid === null)) {', 'if (false) {',
    OUT, 'refuses an alias that is not live'],
  ['header injection: CR/LF in header fields', 'outbound.ts',
    'if (CONTROL.test(value)) return', 'if (false) return',
    OUT, 'refuses a line break in subject'],
  ['header injection: CR/LF in attachment name', 'outbound.ts',
    'if (CONTROL.test(a.name) || CONTROL.test(a.type)) return', 'if (false) return',
    OUT, 'refuses a line break in attachment'],
  ['address check', 'outbound.ts',
    "if (!ADDRESS.test(reply.to)) return 'invalid to address';", '',
    OUT, 'checkReply: addresses'],
  ['recipient cap', 'outbound.ts',
    'if (recipients > OUTBOUND_LIMITS.maxRecipients)', 'if (false)',
    OUT, 'checkReply: addresses'],
  ['attachment count cap', 'outbound.ts',
    'if (reply.attachments.length > OUTBOUND_LIMITS.maxAttachments)', 'if (false)',
    OUT, 'checkReply: addresses'],
  ['attachment size cap', 'outbound.ts',
    'if (bytes > OUTBOUND_LIMITS.maxAttachmentBytes)', 'if (false)',
    OUT, 'checkReply: addresses'],
  ['message size cap', 'outbound.ts',
    'if (size > OUTBOUND_LIMITS.maxOutboundBytes)', 'if (false)',
    OUT, 'refuses an oversize message'],
  ['transient SMTP error is retried', 'outbound.ts',
    'if (e.transient && attempt.attempt', 'if (false && attempt.attempt',
    OUT, 'retries a 4xx'],
  ['retry waits 1, 5, 15 minutes', 'outbound.ts',
    'nextAt: now + RETRY_DELAYS_MS[attempt - 1]', 'nextAt: now',
    OUT, 'retries a 4xx'],
  ['retry reuses the Message-ID', 'outbound.ts',
    'attempt.messageId || newMessageId(alias, msg.envelope?.id)', 'newMessageId(alias)',
    OUT, 'a retry that succeeds'],
  ['5xx is permanent', 'smtp.ts',
    'if (code >= 500) return false;', '',
    OUT, 'a 5xx fails at once'],
  ['refused login is permanent', 'smtp.ts',
    "if (err?.code === 'EAUTH' || ", 'if (',
    OUT, 'sorts errors'],
  ['Mandrill send that throws answers [EMAIL-FAILED]', 'outbound.ts',
    'return fail(`send error: ${errLine(err)}`);', 'return {};',
    OUT, 'a send that throws'],
  ['incomplete request answers [EMAIL-FAILED]', 'outbound.ts',
    "if (!reply) return fail('incomplete", "if (!reply) return ({} as never) || fail('incomplete",
    OUT, 'an incomplete request'],
  ['shadow sends nothing', 'outbound.ts',
    "if (mode === 'shadow') {", 'if (false) {',
    OUT, 'shadow checks and logs'],
  ['SMTP is off by default', 'smtp.ts',
    "const v = (value || 'off')", "const v = (value || 'live')",
    OUT, 'off \\(the default\\)'],
  ['password taken out of error text', 'smtp.ts',
    ".split(cred.pass).join('***')", '',
    OUT, 'takes the password out'],
  ['TLS certificate checked', 'smtp.ts',
    'rejectUnauthorized: true', 'rejectUnauthorized: false',
    OUT, 'uses implicit TLS'],
  ['no file or URL access from a request', 'smtp.ts',
    'disableFileAccess: true', 'disableFileAccess: false',
    OUT, 'cannot turn an attachment'],
  ['no subject or outside address in logs', 'outbound.ts',
    'console.log(`[OUTBOUND] smtp alias=${alias} rcpt=${rcpt} result=${status}', 'console.log(`[OUTBOUND] smtp alias=${alias} rcpt=${reply.to} subject=${subject} result=${status}',
    OUT, 'sends as the alias'],
  ['refused recipient named in [EMAIL-SENT]', 'outbound.ts',
    "const status = rejected.length ? 'partial' : 'sent';", "const status = 'sent' as string; rejected = [];",
    OUT, 'a recipient the server refuses'],
  ['Message-ID from the AMP id survives a resend', 'smtp.ts',
    'const local = ampId ?', 'const local = false ?',
    OUT, 'keeps its Message-ID'],
  ['echoed addresses out of the logs', 'outbound.ts',
    'const logReason = hideAddresses(e.message);', 'const logReason = e.message;',
    OUT, 'a 5xx fails at once'],
  ['email index decides ownership', 'outbound.ts',
    'const entry = (await fetchEmailIndex(config))[address];', 'const entry = undefined as any;',
    OUT, 'email index decides'],
  ['a failed queue answers [EMAIL-FAILED]', 'outbound.ts',
    'if (msg?.envelope?.from) {', 'if (false) {',
    OUT, 'cannot be queued'],
  ['a request that cannot be removed is not sent again', 'outbound.ts',
    'if (unremovable.has(filePath)) continue;', '',
    OUT, 'cannot be removed after sending'],
  ['send_as needs a mailbox with smtp', 'mail-config.ts',
    'if (!mb.smtp) throw new ConfigError', 'if (false) throw new ConfigError',
    OUT, 'left out of the configuration'],
  ['pending: a done id is acknowledged, not sent again', 'outbound.ts',
    '} else if (!seen && isEmailReplyMessage(msg)) {', '} else if (isEmailReplyMessage(msg)) {',
    PEND, 'crash before the ack'],
  ['pending: cut off mid-send is answered, not resent', 'outbound.ts',
    "if (seen?.state === 'started') {", 'if (false) {',
    PEND, 'cut off mid-send'],
  ['pending: acknowledged only after processing', 'outbound.ts',
    'const seen = processed[id];', "await fetch(`${base}/ack`, { method: 'POST', headers, body: JSON.stringify({ ids: [id] }) }); const seen = processed[id];",
    PEND, 'acknowledges it only after'],
  ['pending: an unreadable ledger is not an empty one', 'outbound.ts',
    '  throw new Error(`${path.basename(file)} and its .bak are unreadable', '  return {}; throw new Error(`${path.basename(file)} and its .bak are unreadable',
    PEND, 'unreadable ledger'],
  ['pending: a queued SMTP retry is not answered [EMAIL-FAILED] after a crash', 'outbound.ts',
    "if (seen?.state === 'started' && fs.existsSync(path.join(retryDir(config), name))) {", 'if (false) {',
    PEND, 'left to the retry'],
  ['pending: the answer size is bounded', 'outbound.ts',
    "if (Number(res.headers.get('content-length')) > maxBytes) {", 'if (false) {',
    PEND, 'wrong shape, unreadable or too large'],
  // IMAP inbound (spec 3.2-3.5, 3.8, 3.10, 3.12)
  ['IMAP: EXAMINE only, nothing marked read', 'imap-client.ts',
    'mailboxOpen(folder, { readOnly: true })', 'mailboxOpen(folder, { readOnly: false })',
    SVC, 'read-only end to end'],
  ['IMAP: TLS certificate checked', 'imap-client.ts',
    'rejectUnauthorized: true', 'rejectUnauthorized: false',
    SVC, 'the server certificate is checked'],
  ['IMAP: first run announces nothing old', 'imap-engine.ts',
    'lastUid: newest };\n        this.d.log', 'lastUid: 0 };\n        this.d.log',
    ENG, 'first run sets every group cursor'],
  ['IMAP: no state while aliases are live is not a silent first run', 'imap-engine.ts',
    'if (this.fresh && !this.d.firstRunAllowed) {', 'if (false) {',
    ENG, 'live mode, no state at all'],
  ['IMAP: MAIL_ALLOW_FIRST_RUN is off by default', 'imap-service.ts',
    "firstRunAllowed: this.mode === 'shadow' || this.d.config.allowFirstRun ||", "firstRunAllowed: true ||",
    SVC, 'live mode with no state stops that mailbox'],
  ['IMAP: UIDVALIDITY change replays nothing', 'imap-engine.ts',
    'if (c.uidValidity !== info.uidValidity) {', 'if (false) {',
    ENG, 'UIDVALIDITY changed'],
  ['IMAP: Message-ID dedupe', 'imap-engine.ts',
    'const pending = list.filter((x) => st.delivered[`${key}|${x.route.agentAddress}`] === undefined);', 'const pending = list;',
    ENG, 'one alias copied to two agents'],
  ['IMAP: retry, not loss', 'imap-engine.ts',
    'if (c.retries[r] >= mb.limits.maxSendRetries) {', 'if (c.retries[r] >= 1) {',
    ENG, 'a failed delivery stops the batch'],
  ['IMAP: cursor survives a restart (state saved)', 'imap-state.ts',
    '  save(): void {', '  save(): void { return;',
    ENG, 'the cursor survives a restart'],
  ['IMAP: corrupt state file, .bak used', 'imap-state.ts',
    '    if (bak.ok) {', '    if (false) {',
    STATE, 'a corrupt file is never a silent first run'],
  ['IMAP: corrupt state and .bak stop IMAP, no first run', 'imap-state.ts',
    '    throw new StateCorruptError(\n      `IMAP state', '    this.state = { version: 1, mailboxes: {} }; return; throw new StateCorruptError(\n      `IMAP state',
    SVC, 'a corrupt state file and .bak'],
  ['IMAP: spoofed operator quarantined', 'imap-engine.ts',
    "if (cls.cls === 'spoofed') {", 'if (false) {',
    ENG, 'a spoofed operator is quarantined'],
  ['IMAP trust: our authserv-id only', 'imap-trust.ts',
    'if (parsed && parsed.authservId === authservId.toLowerCase()) return parsed;', 'if (parsed) return parsed;',
    TRUST, 'names another server'],
  ['IMAP trust: DKIM must align with From', 'imap-trust.ts',
    "if (auth.dkim.some((d) => d.result === 'pass' && aligned(d.d, fromDomain))) return 'dkim';", "if (auth.dkim.some((d) => d.result === 'pass')) return 'dkim';",
    TRUST, 'look-alike From domain'],
  ['sender rules need authentication (router)', 'router.ts',
    'if (rule && senderAuthenticated) return', 'if (rule) return',
    ROUTER, 'applies only to an authenticated sender'],
  ['sender rules need authentication (IMAP engine)', 'imap-engine.ts',
    'const t = await this.targets(p, group, spam, cls.via !== undefined);', 'const t = await this.targets(p, group, spam, true);',
    ENG, 'never applies to an unauthenticated sender'],
  ['IMAP: exact alias match', 'imap-mail.ts',
    'if (aliases.has(a) && !seen.has(a))', "if ([...aliases].some((x) => a.includes(x.split('@')[0])) && !seen.has(a))",
    MAIL, 'exact match only'],
  ['IMAP: held agent gets nothing', 'imap-engine.ts',
    'const deliverNow = pending.filter((x) => !this.onHold(x.route));', 'const deliverNow = pending;',
    ENG, 'held mail is recorded'],
  ['IMAP: held mail is not lost', 'imap-engine.ts',
    '        st.held.push(rec);', '',
    ENG, 'held mail is recorded'],
  ['IMAP: live_aliases from_uid', 'imap-engine.ts',
    'uid >= l.fromUid', 'true',
    ENG, 'only aliases live for the folder'],
  ['IMAP: only live aliases delivered in live mode', 'imap-engine.ts',
    '    if (this.d.liveOnly) {', '    if (false) {',
    ENG, 'an empty live_aliases delivers nothing'],
  ['IMAP: message size cap', 'imap-engine.ts',
    'const headersOnly = item.size > mb.limits.maxFetchBytes;', 'const headersOnly = false;',
    ENG, 'over max_fetch_bytes'],
  ['IMAP: attachment size cap', 'imap-mail.ts',
    "if (att.size > limits.maxAttachmentBytes && !att.dropped) att.dropped = 'too-large';", '',
    MAIL, 'over the size cap'],
  ['IMAP: attachment count cap', 'imap-mail.ts',
    "if (body.attachments.length > limits.maxAttachments) att.dropped = 'too-many';", '',
    MAIL, 'past max_attachments'],
  ['IMAP: attachments streamed to disk, not held in memory', 'imap-mail.ts',
    "          if (out && !att.dropped && !out.write(chunk)) await once(out, 'drain');", "          (globalThis as any).__keep = [...((globalThis as any).__keep ?? []), chunk]; if (out && !att.dropped && !out.write(chunk)) await once(out, 'drain');",
    MAIL, 'streamed to disk'],
  ['IMAP: no subject or outside address in the per-mail line', 'imap-engine.ts',
    'sender-domain=${domainOf(p.from)} authserv-ids', 'sender=${p.from} subject=${p.subject} authserv-ids',
    ENG, 'delivers nothing, stages nothing'],
  ['IMAP: no Message-ID in the dead-letter line', 'imap-engine.ts',
    'Message-ID hash ${idHash(messageId)}', 'Message-ID ${messageId}',
    ENG, 'a failed delivery stops the batch'],
  ['IMAP: shadow delivers nothing', 'imap-engine.ts',
    '      if (this.d.shadow) {', '      if (false) {',
    ENG, 'delivers nothing, stages nothing'],
  ['IMAP: shadow state only under shadow/', 'imap-service.ts',
    "return this.mode === 'shadow' ? path.join(this.d.config.stateDir, 'shadow') : this.d.config.stateDir;", 'return this.d.config.stateDir;',
    SVC, 'shadow mode writes state only'],
  ['IMAP: login paused after 3 refusals', 'imap-service.ts',
    'if (st.login.failures >= LOGIN_FAILURES_BEFORE_PAUSE) {', 'if (false) {',
    SVC, 'login refused 3 times'],
  ['IMAP: network errors back off', 'imap-service.ts',
    'if (bo && bo.until > now.getTime()) return;', '',
    SVC, 'network errors back off'],
  ['IMAP: business-hours window', 'imap-schedule.ts',
    '  if (s.window && (!bh || !inBusinessHours(now, timeZone, bh))) return false;', '',
    SCHED, 'business-hours group does not poll'],
  ['IMAP trust is not the Mandrill rule; spam folder forced external', 'deliver.ts',
    '  const trustOverride: TrustResult | undefined = imap || email.spamFolder', '  const trustOverride: TrustResult | undefined = false',
    DELIVER, 'spam-folder mail is forced external'],
];

let failed = 0;
for (const [guard, file, text, replacement, testFile, pattern] of rows) {
  const tmp = fs.mkdtempSync(path.join(root, '.guard-'));
  try {
    fs.cpSync(path.join(root, 'src'), path.join(tmp, 'src'), { recursive: true });
    const target = path.join(tmp, 'src', file);
    const source = fs.readFileSync(target, 'utf-8');
    const count = source.split(text).length - 1;
    if (count !== 1) {
      console.error(`FAIL  ${guard}: mutation text found ${count} times in ${file} (the code moved; update the row)`);
      failed++;
      continue;
    }
    fs.writeFileSync(target, source.replace(text, () => replacement));
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--test', `--test-name-pattern=${pattern}`, path.join(tmp, 'src', testFile)],
      { cwd: root, encoding: 'utf-8' });
    if (run.status === 0) {
      console.error(`FAIL  ${guard}: the test "${pattern}" still passes without the guard`);
      failed++;
    } else {
      console.log(`ok    ${guard}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
console.log(`${rows.length - failed}/${rows.length} guards caught by their tests`);
process.exit(failed ? 1 : 0);
