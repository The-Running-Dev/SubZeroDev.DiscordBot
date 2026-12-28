import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fail, ok, type Result } from '../core/index.ts';
import type { ClearingHealth } from '../clearing/index.ts';
import { type ConnectionStatus, type DiscordHealth, lanes } from '../discord/index.ts';
import type { Schedules } from '../schedules/index.ts';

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
  return listen(server, port, 'portNotFree');
}

/** Figures for whoever runs the bot. Like the health answer, they name no server, channel or person. */
export interface Figures {
  discord: DiscordHealth;
  clearing: ClearingHealth;
  schedules: ReturnType<Schedules['health']>;
  databaseWritable: boolean;
  servers: number;
}

/** In the Prometheus text format. */
export function metricsText({ discord, clearing, schedules, databaseWritable, servers }: Figures): string {
  const lines: string[] = [];
  const add = (name: string, type: 'counter' | 'gauge', values: Record<string, number>): void => {
    lines.push(`# TYPE ${name} ${type}`, ...Object.entries(values).map(([labels, value]) => `${name}${labels} ${value}`));
  };
  const one = (name: string, type: 'counter' | 'gauge', value: number): void => add(name, type, { '': value });
  one('bot_reconnects_total', 'counter', discord.reconnects);
  one('bot_fresh_starts_total', 'counter', discord.freshStarts);
  one('bot_rate_limit_waits_total', 'counter', discord.rateLimitWaits);
  one('bot_refused_requests_total', 'counter', discord.refusals);
  add('bot_waiting_requests', 'gauge', Object.fromEntries(lanes.map((kind) => [`{kind="${kind}"}`, discord.waiting[kind]])));
  one('bot_clearing_channels_running', 'gauge', clearing.running);
  one('bot_clearing_channels_waiting', 'gauge', clearing.waiting);
  one('bot_messages_deleted_total', 'counter', clearing.messagesDeleted);
  one('bot_clearing_longest_without_progress_seconds', 'gauge', clearing.longestWithoutProgressMs / 1000);
  one('bot_schedules_active', 'gauge', schedules.active);
  one('bot_schedules_held', 'gauge', schedules.held);
  one('bot_schedules_late', 'gauge', schedules.late);
  one('bot_schedules_latest_by_seconds', 'gauge', schedules.latestByMs / 1000);
  one('bot_database_writable', 'gauge', databaseWritable ? 1 : 0);
  one('bot_servers', 'gauge', servers);
  return `${lines.join('\n')}\n`;
}

/** Its own port, without a sign-in: nothing else is answered there. */
export function serveMetrics(port: number, figures: () => Figures): Promise<Result<HealthServer, { module: 'app'; code: 'metricsPortNotFree' }>> {
  const server = createServer((request, response) => {
    request.resume();
    const send = (status: number, body = ''): void => {
      response.writeHead(status, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
      response.end(body);
    };
    const [path] = (request.url ?? '').split('?');
    if (path !== '/metrics') return send(404);
    if (request.method !== 'GET' && request.method !== 'HEAD') return send(405);
    let text: string;
    try {
      text = metricsText(figures());
    } catch {
      return send(500);
    }
    send(200, text);
  });
  return listen(server, port, 'metricsPortNotFree');
}

function listen<Code extends string>(server: Server, port: number, code: Code): Promise<Result<HealthServer, { module: 'app'; code: Code }>> {
  return new Promise((resolve) => {
    server.once('error', () => resolve(fail({ module: 'app', code })));
    server.listen(port, () => resolve(ok({
      port: (server.address() as AddressInfo).port,
      close: () => new Promise<void>((closed) => {
        server.close(() => closed());
        server.closeAllConnections();
      }),
    })));
  });
}
