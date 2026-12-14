/** A fake platform for the heartbeat tests: an HTTPS server (the test certificate) that records each call. */

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';

const here = path.dirname(fileURLToPath(import.meta.url));
const CERT = fs.readFileSync(path.join(here, 'fixtures', 'test-imap-cert.pem'));
const KEY = fs.readFileSync(path.join(here, 'fixtures', 'test-imap-key.pem'));
const TOKEN = 'CANARY-TOKEN-3f9a';

export interface Beat { method: string; url: string; auth: string | undefined; body: string; contentType: string | undefined }

/** A fake platform: answers the heartbeat route with `answer` (default 204) and records each call. */
export async function fakePlatform(answer: () => number = () => 204, tls = true) {
  const beats: Beat[] = [];
  const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      beats.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body, contentType: req.headers['content-type'] });
      res.writeHead(answer()).end();
    });
  };
  const server = tls ? https.createServer({ key: KEY, cert: CERT }, handler) : http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `${tls ? 'https' : 'http'}://127.0.0.1:${port}`,
    beats,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

export const platformFor = (url: string, companyId = 'acme-co') => ({ url, companyId, token: TOKEN });
export { CERT as PLATFORM_CA, TOKEN as PLATFORM_TOKEN };
