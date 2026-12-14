import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { resolveAgents, resolveImapAgents, senderMatches } from '../router.js';
import { fakeMaestro, testConfig } from './helpers.js';

// One fake AI Maestro for the file: the router caches the email index for a minute.
let maestro: Awaited<ReturnType<typeof fakeMaestro>>;
before(async () => {
  maestro = await fakeMaestro({ index: {
    'hello@acme.example': { agentId: '1', agentName: 'acme-hello', displayName: 'Hello', primary: true },
    'security@acme.example': { agentId: '2', agentName: 'acme-indexed', displayName: 'Indexed', primary: true },
    'dev@acme.example': { agentId: '3', agentName: 'acme-indexed', displayName: 'Indexed', primary: true },
  } });
});
after(async () => { await maestro.close(); });

const routing = {
  routes: {
    'sales@acme.example': { agent: 'acme-sales' },
    'support@acme.example': { agent: 'acme-support', urgent: true },
    'security@acme.example': { agents: ['acme-security', 'acme-counsel'] },
    'dev@acme.example': { agent: 'acme-dev', from_rules: [{ from: 'noreply@ci.example', agent: 'acme-ci' }, { from: '@builds.example', agents: ['acme-ci', 'acme-ops'] }] },
  },
  defaults: { acme: { agent: 'acme-desk' } },
};
const cfg = () => testConfig(routing, { amp: { ...testConfig({}).amp, maestroUrl: maestro.url } });
const names = (r: { agentName: string }[]) => r.map((x) => x.agentName);

describe('resolveAgents', () => {
  it('one alias, one agent, addressed <agent>@<org>.aimaestro.local', async () => {
    const r = await resolveAgents('sales@acme.example', 'someone@outside.example', 'acme', cfg(), true);
    assert.deepStrictEqual(r.map((x) => x.agentAddress), ['acme-sales@acme.aimaestro.local']);
    assert.strictEqual(r[0].matchType, 'exact');
  });
  it('one alias copied to two agents', async () => {
    const r = await resolveAgents('security@acme.example', 'someone@outside.example', 'acme', cfg(), true);
    assert.deepStrictEqual(names(r), ['acme-security', 'acme-counsel']);
  });
  it('an explicit copy list or a matching sender rule wins over the email index; otherwise the index decides', async () => {
    assert.deepStrictEqual(names(await resolveAgents('security@acme.example', 'a@b.example', 'acme', cfg(), true)), ['acme-security', 'acme-counsel']);
    assert.deepStrictEqual(names(await resolveAgents('dev@acme.example', 'noreply@ci.example', 'acme', cfg(), true)), ['acme-ci']);
    assert.deepStrictEqual(names(await resolveAgents('dev@acme.example', 'someone@else.example', 'acme', cfg(), true)), ['acme-indexed']);
  });
  it('a sender rule sends one sender to a different agent than the alias owner', async () => {
    assert.deepStrictEqual(names(await resolveAgents('dev@acme.example', 'noreply@ci.example', 'acme', cfg(), true)), ['acme-ci']);
    assert.deepStrictEqual(names(await resolveAgents('dev@acme.example', 'NoReply@CI.example', 'acme', cfg(), true)), ['acme-ci']);
    assert.deepStrictEqual(names(await resolveAgents('dev@acme.example', 'bot@builds.example', 'acme', cfg(), true)), ['acme-ci', 'acme-ops']);
  });
  it('a sender rule applies only to an authenticated sender; otherwise the normal agent gets it, marked', async () => {
    const r = await resolveAgents('dev@acme.example', 'noreply@ci.example', 'acme', cfg(), false);
    assert.deepStrictEqual(names(r), ['acme-indexed']);
    assert.strictEqual(r[0].fromRuleSkipped, true);
    assert.strictEqual((await resolveAgents('dev@acme.example', 'someone@else.example', 'acme', cfg(), false))[0].fromRuleSkipped, undefined);
  });
  it('every agent after the first of a route is marked as a copy', async () => {
    const r = await resolveAgents('security@acme.example', 'a@b.example', 'acme', cfg(), true);
    assert.deepStrictEqual(r.map((x) => x.copy), [undefined, true]);
  });
  it('negative control: other senders, look-alikes and subdomains get the normal lookup (here the index)', async () => {
    for (const from of ['someone@ci.example', 'noreply@ci.example.evil', 'xnoreply@ci.example', 'bot@x.builds.example', '']) {
      assert.deepStrictEqual(names(await resolveAgents('dev@acme.example', from, 'acme', cfg(), true)), ['acme-indexed'], from);
    }
  });
  it('urgent comes from the route', async () => {
    assert.strictEqual((await resolveAgents('support@acme.example', 'a@b.example', 'acme', cfg(), true))[0].urgent, true);
    assert.strictEqual((await resolveAgents('sales@acme.example', 'a@b.example', 'acme', cfg(), true))[0].urgent, false);
  });
  it('the email index first, then the tenant default; nothing for an unknown tenant', async () => {
    assert.deepStrictEqual(names(await resolveAgents('hello@acme.example', 'a@b.example', 'acme', cfg(), true)), ['acme-hello']);
    const fallback = await resolveAgents('nobody@acme.example', 'a@b.example', 'acme', cfg(), true);
    assert.deepStrictEqual(names(fallback), ['acme-desk']);
    assert.strictEqual(fallback[0].matchType, 'default');
    assert.deepStrictEqual(await resolveAgents('nobody@acme.example', 'a@b.example', 'other', cfg(), true), []);
  });
  it('the alias is matched exactly (case-insensitive), never by substring', async () => {
    assert.deepStrictEqual(names(await resolveAgents('SALES@Acme.Example', 'a@b.example', 'acme', cfg(), true)), ['acme-sales']);
    for (const alias of ['presales@acme.example', 'sales@acme.example.evil', 'sales@acme.exampl']) {
      assert.deepStrictEqual(names(await resolveAgents(alias, 'a@b.example', 'acme', cfg(), true)), ['acme-desk'], alias);
    }
  });
});

describe('senderMatches', () => {
  it('exact address, or @domain for exactly that domain', () => {
    assert.strictEqual(senderMatches('a@x.example', 'a@x.example'), true);
    assert.strictEqual(senderMatches('a@x.example', '@x.example'), true);
    assert.strictEqual(senderMatches('a@y.x.example', '@x.example'), false);
    assert.strictEqual(senderMatches('a@b@x.example', '@x.example'), false);
    assert.strictEqual(senderMatches('', '@x.example'), false);
  });
});

describe('resolveImapAgents (spec 3.4 step 2: the route is the authority on the IMAP path)', () => {
  it('a route wins over the email index', async () => {
    // dev@ and security@ are also in the index (acme-indexed): the route decides
    assert.deepStrictEqual(names(await resolveImapAgents('dev@acme.example', 'a@b.example', 'acme', cfg(), true)), ['acme-dev']);
    assert.deepStrictEqual(names(await resolveImapAgents('security@acme.example', 'a@b.example', 'acme', cfg(), true)), ['acme-security', 'acme-counsel']);
  });
  it('no route: the index; not in the index: the tenant default', async () => {
    assert.deepStrictEqual(names(await resolveImapAgents('hello@acme.example', 'a@b.example', 'acme', cfg(), true)), ['acme-hello']);
    assert.deepStrictEqual(names(await resolveImapAgents('nobody@acme.example', 'a@b.example', 'acme', cfg(), true)), ['acme-desk']);
  });
  it('no route and the index cannot be reached: throws (retried), never the tenant default', async () => {
    const down = testConfig(routing, { amp: { ...testConfig({}).amp, maestroUrl: 'http://127.0.0.1:1' } });
    await assert.rejects(resolveImapAgents('hello@acme.example', 'a@b.example', 'acme', down, true));
    // a route needs no index
    assert.deepStrictEqual(names(await resolveImapAgents('sales@acme.example', 'a@b.example', 'acme', down, true)), ['acme-sales']);
  });
  it('sender rules only for an authenticated sender; copies marked', async () => {
    assert.deepStrictEqual(names(await resolveImapAgents('dev@acme.example', 'noreply@ci.example', 'acme', cfg(), true)), ['acme-ci']);
    const r = await resolveImapAgents('dev@acme.example', 'noreply@ci.example', 'acme', cfg(), false);
    assert.deepStrictEqual([names(r), r[0].fromRuleSkipped], [['acme-dev'], true]);
    assert.deepStrictEqual((await resolveImapAgents('security@acme.example', 'a@b.example', 'acme', cfg(), true)).map((x) => x.copy), [undefined, true]);
  });
});
