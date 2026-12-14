import { describe, it } from 'node:test';
import assert from 'node:assert';
import { sendNotice } from '../amp-notify.js';
import { fakeMaestro, testConfig } from './helpers.js';
import { acmeRouting } from './imap-fakes.js';

describe('amp-notify', () => {
  it('sends one notification route (signed by signRoute when the bridge has keys; see amp-sign tests); a refusal throws so the caller keeps it', async () => {
    const m = await fakeMaestro({ answer: (n) => (n === 2 ? 503 : 'ok') });
    try {
      const cfg = testConfig(acmeRouting());
      cfg.amp.maestroUrl = m.url;
      const n = { to: 'acme-ops@acme.aimaestro.local', subject: '[ALARM] x', message: 'm', priority: 'high' as const, context: { kind: 'alarm' } };
      await sendNotice(cfg, n);
      const body = m.routes[0].body;
      assert.strictEqual(body.to, 'acme-ops@acme.aimaestro.local');
      assert.strictEqual(body.payload.type, 'notification');
      assert.deepStrictEqual(body.payload.context, { gateway: { kind: 'alarm' } });
      await assert.rejects(sendNotice(cfg, n), /AMP route failed \(503\)/);
    } finally {
      await m.close();
    }
  });
});
