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
