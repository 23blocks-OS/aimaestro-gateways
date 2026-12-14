/** A fake AMP provider for tests: GET /v1/info and a /v1/ws WebSocket on one local port. */

import * as http from 'http';
import type { AddressInfo } from 'net';
import { WebSocketServer, type WebSocket } from 'ws';

export interface FakeConnection {
  socket: WebSocket;
  frames: Array<Record<string, unknown>>;
  openedAt: number;
  send(frame: unknown): void;
  close(code: number, reason?: string): void;
}

export interface FakeProvider {
  url: string;
  connections: FakeConnection[];
  /** Resolves with connection number n (0-based) once it has sent its first frame */
  nextAuthed(n: number): Promise<FakeConnection>;
  stop(): Promise<void>;
}

export async function startFakeProvider(opts: { capabilities?: string[]; answerPing?: boolean } = {}): Promise<FakeProvider> {
  const capabilities = opts.capabilities ?? ['websockets', 'tenant-notify:v1'];
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ provider: 'example', capabilities }));
    } else {
      res.writeHead(404).end();
    }
  });
  const wss = new WebSocketServer({ server, path: '/v1/ws' });
  const connections: FakeConnection[] = [];
  const waiters: Array<{ n: number; resolve: (c: FakeConnection) => void }> = [];

  wss.on('connection', (socket) => {
    const conn: FakeConnection = {
      socket,
      frames: [],
      openedAt: Date.now(),
      send: (frame) => socket.send(JSON.stringify(frame)),
      close: (code, reason) => socket.close(code, reason),
    };
    const index = connections.push(conn) - 1;
    socket.on('message', (raw) => {
      const frame = JSON.parse(String(raw));
      conn.frames.push(frame);
      if (frame.type === 'ping' && opts.answerPing !== false) conn.send({ type: 'pong' });
      if (conn.frames.length === 1) {
        for (const w of waiters.filter((x) => x.n === index)) w.resolve(conn);
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    connections,
    nextAuthed: (n) =>
      connections[n]?.frames.length
        ? Promise.resolve(connections[n])
        : new Promise((resolve) => waiters.push({ n, resolve })),
    stop: async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise((r) => wss.close(r));
      await new Promise((r) => server.close(r));
    },
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
