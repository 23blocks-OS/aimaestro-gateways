/**
 * Run by config-load.test.ts as a child with the credentials on an inherited pipe (CREDENTIALS_FD=3), as AI Maestro
 * starts the gateway: loads the config and prints what it found, never a secret.
 */
import fs from 'node:fs';
import { loadConfig } from '../config.js';

const c = await loadConfig();
let fdOpen = true;
try { fs.fstatSync(3); } catch { fdOpen = false; }
console.log(JSON.stringify({
  mailboxes: Object.keys(c.mailboxCredentials),
  passwordFromPipe: c.mailboxCredentials['acme-desk']?.password === process.argv[2],
  ampKeyFromPipe: c.amp.apiKey === process.argv[3],
  adminTokenFromPipe: c.adminToken === process.argv[4],
  fdOpen,
}));
