import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { StateStore, StateCorruptError, prune, readSeedFile, emptyMailbox, DELIVERED_MAX, DELIVERED_TTL_MS } from '../imap-state.js';
import { tmpDir } from './helpers.js';

function saved(dir: string, lastUid: number) {
  const s = new StateStore(dir);
  s.mailbox('acme-desk').cursors['INBOX#sales'] = { uidValidity: 7, lastUid, retries: {}, lastSlot: null, lastRunAt: null, lastPollOkAt: null };
  s.save();
  return s;
}

describe('IMAP state file', () => {
  it('round-trips, mode 0600, previous version kept as .bak', () => {
    const dir = tmpDir();
    saved(dir, 10);
    const s = saved(dir, 11);
    assert.strictEqual(new StateStore(dir).mailbox('acme-desk').cursors['INBOX#sales'].lastUid, 11);
    assert.strictEqual(fs.statSync(s.file).mode & 0o777, 0o600);
    assert.strictEqual(JSON.parse(fs.readFileSync(`${s.file}.bak`, 'utf8')).mailboxes['acme-desk'].cursors['INBOX#sales'].lastUid, 10);
  });

  it('no file and no .bak: a real first run (empty state)', () => {
    assert.deepStrictEqual(new StateStore(tmpDir()).state, { version: 1, mailboxes: {} });
  });

  it('a corrupt file is never a silent first run: .bak is used', () => {
    const dir = tmpDir();
    saved(dir, 10);
    const s = saved(dir, 11);
    fs.writeFileSync(s.file, '{"version":1,"mailb');
    const again = new StateStore(dir);
    assert.strictEqual(again.recoveredFromBak, true);
    assert.strictEqual(again.mailbox('acme-desk').cursors['INBOX#sales'].lastUid, 10);
  });

  it('a missing main file with a .bak present uses the .bak', () => {
    const dir = tmpDir();
    saved(dir, 10);
    const s = saved(dir, 11);
    fs.rmSync(s.file);
    assert.strictEqual(new StateStore(dir).mailbox('acme-desk').cursors['INBOX#sales'].lastUid, 10);
  });

  it('both unreadable: refuses to load, says what to do', () => {
    const dir = tmpDir();
    const s = saved(dir, 10);
    saved(dir, 11);
    fs.writeFileSync(s.file, 'garbage');
    fs.writeFileSync(`${s.file}.bak`, '{"version":2}');
    assert.throws(() => new StateStore(dir), (e: Error) => e instanceof StateCorruptError && /IMAP stays stopped/.test(e.message) && /Delete both files/.test(e.message));
  });

  it('a well-formed JSON with a bad cursor is corrupt too (no guessing a cursor)', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'imap-state.json'), JSON.stringify({ version: 1, mailboxes: { a: { cursors: { x: { lastUid: -1, uidValidity: 1, retries: {} } }, delivered: {}, held: [] } } }));
    assert.throws(() => new StateStore(dir), StateCorruptError);
  });

  it('after recovering from .bak, the corrupt main file never overwrites the good .bak', () => {
    const dir = tmpDir();
    saved(dir, 10);
    const s = saved(dir, 11);
    fs.writeFileSync(s.file, 'garbage');
    const r = new StateStore(dir);
    r.save();
    assert.strictEqual(JSON.parse(fs.readFileSync(`${s.file}.bak`, 'utf8')).mailboxes['acme-desk'].cursors['INBOX#sales'].lastUid, 10);
  });

  it('delivery keys are kept 30 days, at most 5,000', () => {
    const mb = emptyMailbox();
    const now = Date.now();
    mb.delivered.old = now - DELIVERED_TTL_MS - 1;
    for (let i = 0; i < DELIVERED_MAX + 10; i++) mb.delivered[`k${i}`] = now - i;
    prune(mb, now);
    assert.strictEqual(Object.keys(mb.delivered).length, DELIVERED_MAX);
    assert.ok(!('old' in mb.delivered));
    assert.ok('k0' in mb.delivered && !(`k${DELIVERED_MAX + 9}` in mb.delivered));
  });

  it('IMAP_SEED_FILE: read when well formed, ignored (logged) otherwise', () => {
    const dir = tmpDir();
    const good = path.join(dir, 'seed.json');
    fs.writeFileSync(good, JSON.stringify({ 'acme-desk': { INBOX: { uidValidity: 7, lastUid: 120 } } }));
    assert.deepStrictEqual(readSeedFile(good), { 'acme-desk': { INBOX: { uidValidity: 7, lastUid: 120 } } });
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, JSON.stringify({ 'acme-desk': { INBOX: { lastUid: 120 } } }));
    const orig = console.error; console.error = () => {};
    try { assert.strictEqual(readSeedFile(bad), null); } finally { console.error = orig; }
    assert.strictEqual(readSeedFile(undefined), null);
  });
});
