#!/usr/bin/env node
/**
 * Release build (G0): the gateway as one self-contained file, its admin UI beside it, and their SHA-256.
 *
 *   release/email-gateway-<version>.mjs        run with: node --max-old-space-size=192 email-gateway-<version>.mjs
 *   release/email-gateway-ui-<version>.tar.gz  holds ui/dist/...; unpack it beside the .mjs (optional: the API runs without it)
 *   release/SHA256SUMS                          sha256sum format, checked with: sha256sum -c SHA256SUMS
 *
 * The .mjs bundles every dependency (no node_modules, no tsx, no npm at run time); .env and routing.yaml are looked
 * for beside it. Before it is written out the bundle runs the process tests from a folder outside this tree, so an
 * import the bundle left out cannot be found in node_modules by accident.
 *
 * Flags: --skip-ui (no UI build and no UI asset), --skip-smoke (no process tests).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const out = path.join(root, 'release');
const bundleName = `email-gateway-${version}.mjs`;
const uiName = `email-gateway-ui-${version}.tar.gz`;

function run(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { stdio: 'inherit', ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${argv.join(' ')} failed (${r.status ?? r.signal})`);
}

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out);

await build({
  entryPoints: [path.join(root, 'src', 'server.ts')],
  outfile: path.join(out, bundleName),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // CommonJS dependencies call require() for Node's own modules: give the ESM bundle one
  banner: { js: "import { createRequire as __gwCreateRequire } from 'node:module'; const require = __gwCreateRequire(import.meta.url);" },
  // app-root.ts: every module shares the bundle's URL, so the gateway's folder is the bundle's own
  define: { __EMAIL_GATEWAY_BUNDLE__: 'true' },
  legalComments: 'eof',
  logLevel: 'warning',
});

if (!args.has('--skip-smoke')) {
  // Outside this tree: no node_modules above it to hide a missing import
  const away = fs.mkdtempSync(path.join(os.tmpdir(), 'email-gw-release-'));
  try {
    fs.copyFileSync(path.join(out, bundleName), path.join(away, bundleName));
    run(process.execPath, ['--import', 'tsx', '--test', 'src/__tests__/server-process.test.ts'], {
      cwd: root, env: { ...process.env, GATEWAY_ENTRY: path.join(away, bundleName) },
    });
  } finally {
    fs.rmSync(away, { recursive: true, force: true });
  }
}

const assets = [bundleName];
if (!args.has('--skip-ui')) {
  run('npm', ['ci', '--no-audit', '--no-fund', '--ignore-scripts'], { cwd: path.join(root, 'ui') });
  run('npm', ['run', 'build'], { cwd: path.join(root, 'ui') });
  run('tar', ['-czf', path.join(out, uiName), '-C', root, 'ui/dist']);
  assets.push(uiName);
}

const sums = assets.map((name) => `${createHash('sha256').update(fs.readFileSync(path.join(out, name))).digest('hex')}  ${name}`);
fs.writeFileSync(path.join(out, 'SHA256SUMS'), `${sums.join('\n')}\n`);
console.log(`\nemail-gateway ${version} release in ${path.relative(process.cwd(), out) || '.'}:\n${sums.join('\n')}`);
