import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type WebSocket, WebSocketServer } from 'ws';
import { type Millis, type Snowflake, snowflakeAt } from '../core/index.ts';

const day = 24 * 3_600_000;
const bits = { view: 1n << 10n, manage: 1n << 13n, history: 1n << 16n };
const systemTypes = new Set([1, 2, 3, 4, 5, 21]);

export interface Seen { method: string; path: string; body: unknown; at: number }
interface Answer { status: number; body?: unknown; headers?: Record<string, string> }
interface Event { op: 0; s: number; t: string; d: unknown }
interface Reply { text: string; buttons: { id: string; label: string }[]; private: boolean }
interface FakeMessage { id: Snowflake; type: number; content: string }

/** Behaves like Discord as far as the bot uses it, on this computer, with a clock that tests can move. */
export class FakeDiscord {
  readonly guildId = '100' as Snowflake;
  readonly channelId = '200' as Snowflake;
  readonly botId = '300' as Snowflake;
  readonly moderator = '400' as Snowflake;
  readonly member = '500' as Snowflake;
  readonly moderatorRole = '600' as Snowflake;
  /** The token that works. */
  token = 'secret-bot-token';
  /** Whether "Server Members Intent" is switched on for the application. */
  membersAccess = true;
  readonly requests: Seen[] = [];
  /** Newest last. */
  messages: FakeMessage[] = [];
  readonly memberRoles = new Map<Snowflake, Snowflake[]>([[this.moderator, [this.moderatorRole]], [this.member, []], [this.botId, [this.moderatorRole]]]);
  /** Replies by interaction: the first is the private original, the rest came after it. */
  readonly replies = new Map<string, Reply[]>();
  channelType = 0;
  /** The channel's own rules. Changing them tells the bot nothing until an event is dispatched. */
  overwrites: { id: Snowflake; type: 0 | 1; allow: string; deny: string }[] = [];
  /** Looked at before the ordinary answer; null means "answer as usual". */
  intercept: (request: Seen) => Answer | null | Promise<Answer | null> = () => null;
  /** What Discord repeats, of the events the bot already has, when a connection resumes. */
  repeatedOnResume = 0;
  /** How often the bot opened a connection for events. */
  connections = 0;
  /** Interactions whose 15 minutes are over. */
  readonly expired = new Set<string>();
  #offline = false;
  #session = 0;
  #events: Event[] = [];
  #offset = 0;
  #serial = 0n;
  readonly #sockets = new Set<WebSocket>();
  /** Those that receive events. */
  readonly #ready = new Set<WebSocket>();
  readonly #http = createServer((request, response) => {
    void this.#read(request).then(async (seen) => {
      this.requests.push(seen);
      const allowed = /^\/(interactions|webhooks)\//.test(seen.path) || request.headers.authorization === `Bot ${this.token}`;
      const answer = (await this.intercept(seen)) ?? (allowed ? this.#answer(seen) : this.#refuse(401, 0));
      response.writeHead(answer.status, answer.status === 204 ? {} : { 'content-type': 'application/json', ...answer.headers });
      response.end(answer.status === 204 ? undefined : JSON.stringify(answer.body ?? {}));
    });
  });
  readonly #gateway = new WebSocketServer({ server: this.#http });

  get api(): string {
    return `http://127.0.0.1:${(this.#http.address() as AddressInfo).port}/api`;
  }

  async start(): Promise<void> {
    this.#gateway.on('connection', (socket) => {
      this.#sockets.add(socket);
      this.connections += 1;
      socket.on('close', () => {
        this.#sockets.delete(socket);
        this.#ready.delete(socket);
      });
      socket.on('message', (data) => {
        const { op, d } = JSON.parse(String(data)) as { op: number; d: { token: string; intents: number; session_id: string; seq: number } };
        if (op === 1) return socket.send(JSON.stringify({ op: 11 }));
        if (d.token !== this.token) return socket.close(4004);
        if (op === 2 && (d.intents & 2) !== 0 && !this.membersAccess) return socket.close(4014);
        if (op === 2) this.#identify(socket);
        if (op === 6) this.#resume(socket, d.session_id, d.seq);
      });
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }));
    });
    this.#http.on('connection', (connection) => {
      if (this.#offline) connection.destroy();
    });
    await new Promise<void>((resolve) => this.#http.listen(0, '127.0.0.1', resolve));
  }

  async stop(): Promise<void> {
    for (const socket of this.#sockets) socket.terminate();
    this.#gateway.close();
    this.#http.closeAllConnections();
    await new Promise((resolve) => this.#http.close(resolve));
  }

  /** Cuts the connection for events in a way that lets the bot resume it. */
  drop(): void {
    for (const socket of this.#sockets) socket.close(4000);
    this.#ready.clear();
  }

  /** While offline, nothing gets an answer. */
  set offline(offline: boolean) {
    this.#offline = offline;
    if (!offline) return;
    for (const socket of this.#sockets) socket.terminate();
    this.#http.closeAllConnections();
  }

  #identify(socket: WebSocket): void {
    this.#session += 1;
    this.#events = [];
    this.#ready.add(socket);
    this.dispatch('READY', {
      v: 10, user: { id: this.botId, username: 'bot' }, session_id: `s${this.#session}`, resume_gateway_url: this.#gatewayUrl, application: { id: '900', flags: 0 },
      guilds: [{ id: this.guildId, unavailable: true }],
    });
    this.dispatch('GUILD_CREATE', this.#guild());
  }

  #resume(socket: WebSocket, session: string, sequence: number): void {
    if (session !== `s${this.#session}`) return void socket.send(JSON.stringify({ op: 9, d: false }));
    for (const event of this.#events) if (event.s > sequence - this.repeatedOnResume) socket.send(JSON.stringify(event));
    this.#ready.add(socket);
    this.dispatch('RESUMED', {});
  }

  now(): Millis {
    return (Date.now() + this.#offset) as Millis;
  }
  advance(ms: number): void {
    this.#offset += ms;
  }

  post(count: number, { daysOld = 0, type = 0, content = 'hello' }: { daysOld?: number; type?: number; content?: string } = {}): Snowflake[] {
    const made = Array.from({ length: count }, () => ({ id: this.#id(this.now() - daysOld * day), type, content }));
    this.messages = [...this.messages, ...made].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    return made.map((m) => m.id);
  }

  dispatch(t: string, d: unknown): void {
    const event: Event = { op: 0, s: this.#events.length + 1, t, d };
    this.#events.push(event);
    for (const socket of this.#ready) socket.send(JSON.stringify(event));
  }

  /** Delivers the latest command or press once more, as a new event. */
  repeatInteraction(): void {
    const last = this.#events.findLast((event) => event.t === 'INTERACTION_CREATE');
    if (last) this.dispatch(last.t, last.d);
  }

  command(user: Snowflake, name = 'clear'): string {
    return this.#interact(user, { type: 2, data: { id: '1', name, type: 1 } });
  }
  press(user: Snowflake, button: string, on: string): string {
    // An update edits the message the button is on, so both interactions share its replies.
    const token = this.#interact(user, { type: 3, data: { custom_id: button, component_type: 2 } });
    this.replies.set(token, this.replies.get(on) ?? []);
    return token;
  }

  deletes(): Seen[] {
    return this.requests.filter((r) => r.method === 'DELETE' || r.path.endsWith('/bulk-delete'));
  }

  /** Sizes of the delete requests, in order: 1 for a single one. */
  deleteSizes(): number[] {
    return this.deletes().map((r) => (r.method === 'DELETE' ? 1 : (r.body as { messages: string[] }).messages.length));
  }

  #id(at: number): Snowflake {
    this.#serial = (this.#serial + 1n) % (1n << 22n);
    return (BigInt(snowflakeAt(at as Millis)) + this.#serial).toString() as Snowflake;
  }

  #interact(user: Snowflake, what: object): string {
    const id = this.#id(this.now());
    const token = `secret-interaction-${id}`;
    this.replies.set(token, []);
    this.dispatch('INTERACTION_CREATE', {
      id, application_id: '900', token, version: 1, guild_id: this.guildId, channel_id: this.channelId,
      channel: { id: this.channelId, type: this.channelType }, member: { user: { id: user, username: 'Secret Name' }, roles: [] }, ...what,
    });
    return token;
  }

  get #gatewayUrl(): string {
    return this.api.replace('http', 'ws').replace('/api', '');
  }

  #guild(): object {
    return {
      id: this.guildId, name: 'Server', owner_id: '700', member_count: 3,
      roles: this.#roles(),
      channels: [this.channel()], members: [{ user: { id: this.botId }, roles: this.memberRoles.get(this.botId) }],
    };
  }

  #roles(): object[] {
    return [
      { id: this.guildId, name: '@everyone', position: 0, permissions: String(bits.view | bits.history), managed: false },
      { id: this.moderatorRole, name: 'Moderator', position: 1, permissions: String(bits.manage), managed: false },
    ];
  }

  channel(): object {
    return { id: this.channelId, guild_id: this.guildId, name: 'general', type: this.channelType, position: 0, permission_overwrites: this.overwrites };
  }

  async #read(request: IncomingMessage): Promise<Seen> {
    let text = '';
    for await (const chunk of request) text += String(chunk);
    return { method: request.method ?? '', path: (request.url ?? '').replace('/api/v10', ''), body: text === '' ? null : JSON.parse(text), at: performance.now() };
  }

  #refuse(status: number, code: number): Answer {
    return { status, body: { code, message: 'refused' } };
  }

  #answer({ method, path, body }: Seen): Answer {
    const url = new URL(path, 'http://discord');
    const parts = url.pathname.split('/').slice(1);
    const [kind, id, what, last] = parts;
    if (url.pathname === '/gateway/bot') {
      return { status: 200, body: { url: this.#gatewayUrl, shards: 1, session_start_limit: { total: 1000, remaining: 999, reset_after: 0, max_concurrency: 1 } } };
    }
    if (kind === 'applications') return { status: 200, body: [] };
    if (kind === 'interactions') return { status: 204 };
    if (kind === 'webhooks') {
      const replies = this.replies.get(what ?? '');
      if (!replies) return this.#refuse(404, 10015);
      if (this.expired.has(what ?? '')) return this.#refuse(401, 50027);
      const sent = body as { content: string; flags?: number; components: { components: { custom_id: string; label: string }[] }[] };
      const reply: Reply = {
        text: sent.content, private: method === 'PATCH' || sent.flags === 64,
        buttons: sent.components.flatMap((row) => row.components.map((b) => ({ id: b.custom_id, label: b.label }))),
      };
      if (method === 'PATCH') replies[0] = reply;
      else replies.push(reply);
      return { status: 200, body: { id: '1' } };
    }
    if (kind === 'guilds' && what === 'members') {
      const roles = this.memberRoles.get(last as Snowflake);
      return roles ? { status: 200, body: { user: { id: last }, roles } } : this.#refuse(404, 10007);
    }
    if (kind === 'guilds' && what === 'roles') return { status: 200, body: this.#roles() };
    if (kind === 'channels' && id !== this.channelId) return this.#refuse(404, 10003);
    if (kind === 'channels' && what === undefined) return { status: 200, body: this.channel() };
    if (kind === 'channels' && last === 'bulk-delete') return this.#bulkDelete((body as { messages: Snowflake[] }).messages);
    if (kind === 'channels' && what === 'messages' && (method === 'POST' || method === 'PATCH')) {
      const { content } = body as { content: string };
      if (method === 'POST') return { status: 200, body: { id: this.post(1, { content })[0] } };
      const found = this.messages.find((m) => m.id === last);
      if (!found) return this.#refuse(404, 10008);
      found.content = content;
      return { status: 200, body: { id: found.id } };
    }
    if (kind === 'channels' && method === 'GET') {
      // Discord shows an empty channel, not an error, to whoever may not read its history.
      if (this.overwrites.some((o) => (BigInt(o.deny) & bits.history) !== 0n)) return { status: 200, body: [] };
      const before = BigInt(url.searchParams.get('before') ?? 2n ** 64n);
      const page = this.messages.filter((m) => BigInt(m.id) < before).slice(-Number(url.searchParams.get('limit') ?? 50));
      return { status: 200, body: page.reverse().map((m) => ({ ...m, channel_id: this.channelId, author: { id: this.member, username: 'Secret Name' } })) };
    }
    if (kind === 'channels' && method === 'DELETE') {
      const found = this.messages.find((m) => m.id === last);
      if (!found) return this.#refuse(404, 10008);
      if (systemTypes.has(found.type)) return this.#refuse(403, 50021);
      this.messages = this.messages.filter((m) => m !== found);
      return { status: 204 };
    }
    return this.#refuse(404, 0);
  }

  #bulkDelete(ids: Snowflake[]): Answer {
    if (ids.length < 2 || ids.length > 100 || new Set(ids).size !== ids.length) return this.#refuse(400, 50035);
    if (ids.some((id) => BigInt(id) < BigInt(snowflakeAt((this.now() - 14 * day) as Millis)))) return this.#refuse(400, 50034);
    this.messages = this.messages.filter((m) => !ids.includes(m.id));
    return { status: 204 };
  }
}
