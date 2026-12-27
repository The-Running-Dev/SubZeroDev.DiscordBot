import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fail, ok, type Result } from '../core/index.ts';
import type { ConnectionStatus } from '../discord/index.ts';

/** Anyone may read this, so it names no server, channel or person, and no path. */
export interface Health {
  healthy: boolean;
  version: string;
  connection: ConnectionStatus | 'notStarted';
  database: 'writable' | 'notWritable' | 'notOpen';
  /** The setting or switch that is wrong, if that is what stops the bot. */
  wrong: string | null;
}

export interface HealthServer { port: number; close(): Promise<void> }

/** `others` answers every path but the health address; without it there is nothing else. */
export function serveHealth(port: number, health: () => Health, others?: RequestListener): Promise<Result<HealthServer, { module: 'app'; code: 'portNotFree' }>> {
  const server = createServer((request, response) => {
    // Whoever asks has nothing to send; a body would otherwise stay unread on the connection.
    request.resume();
    const [path] = (request.url ?? '').split('?');
    const send = (status: number, body: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    if (path !== '/healthz') return others ? others(request, response) : send(404, { error: 'notFound' });
    if (request.method !== 'GET' && request.method !== 'HEAD') return send(405, { error: 'methodNotAllowed' });
    const now = health();
    send(now.healthy ? 200 : 503, now);
  });
  return new Promise((resolve) => {
    server.once('error', () => resolve(fail({ module: 'app', code: 'portNotFree' })));
    server.listen(port, () => resolve(ok({
      port: (server.address() as AddressInfo).port,
      close: () => new Promise<void>((closed) => {
        server.close(() => closed());
        server.closeAllConnections();
      }),
    })));
  });
}
