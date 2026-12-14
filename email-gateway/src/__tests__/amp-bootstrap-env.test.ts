import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { persistToEnv } from '../amp-bootstrap.js';
import { tmpDir } from './helpers.js';

describe('bootstrap writes .env for the owner only', () => {
  it('a new .env and one that was 0644 both end 0600', () => {
    const dir = tmpDir('email-env-');
    const fresh = path.join(dir, 'fresh.env');
    const old = path.join(dir, 'old.env');
    fs.writeFileSync(old, 'PORT=3020\n', { mode: 0o644 });
    fs.chmodSync(old, 0o644);
    const umask = process.umask(0o022);
    try {
      for (const f of [fresh, old]) {
        persistToEnv(f, 'amp_live_sk_test', 'email-bot@acme.aimaestro.local', 'acme', '/tmp/x');
        assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600, f);
      }
    } finally {
      process.umask(umask);
    }
  });
});
