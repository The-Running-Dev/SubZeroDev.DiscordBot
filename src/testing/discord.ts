import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type WebSocket, WebSocketServer } from 'ws';
import { type Millis, type Snowflake, snowflakeAt } from '../core/index.ts';

const day = 24 * 3_600_000;
const bits = { channels: 1n << 4n, view: 1n << 10n, manage: 1n << 13n, history: 1n << 16n, connect: 1n << 20n, threads: 1n << 34n, kick: 1n << 1n, ban: 1n << 2n, moderate: 1n << 40n, react: 1n << 6n };
const systemTypes = new Set([1, 2, 3, 4, 5, 21]);

export interface SignedIn { userId: Snowflake; guildIds: Snowflake[] }
export interface Seen { method: string; path: string; body: unknown; at: number; file: { name: string; text: string } | null;
  /** What the request gave for Discord's audit log, which is also what its ban list shows. */
  reason: string | null }
interface Answer { status: number; body?: unknown; headers?: Record<string, string> }
interface Event { op: 0; s: number; t: string; d: unknown }
interface Reply { text: string; file: { name: string; text: string } | null; buttons: { id: string; label: string }[]; private: boolean }
interface FakeAuthor { id: Snowflake; bot?: true; webhook?: true }
interface FakeMessage { id: Snowflake; type: number; content: string; pinned: boolean; author: FakeAuthor; components?: FakeRow[];
  /** Who reacted with what, by the name an address gives the emoji: one character, or `name:id`. */
  reactions?: Map<string, Set<Snowflake>> }
/** A row of buttons, or the one list it can hold instead, as the bot sent it. */
export interface FakeRow { components: { type: number; custom_id: string; label?: string; emoji?: { name: string; id?: string }; max_values?: number; options?: { value: string; label: string; emoji?: { name: string; id?: string } }[] }[] }
interface FakeOverwrite { id: Snowflake; type: 0 | 1; allow: string; deny: string }
/** `type` is Discord's number: 0 text, 2 voice, 4 category, 5 announcement, 13 stage, 15 forum. */
export interface FakeChannel { id: Snowflake; name: string; type: number; parentId: Snowflake | null; position: number;
  overwrites: FakeOverwrite[]; messages: FakeMessage[];
  /** The server it is in. */
  guildId: Snowflake;
  /** What else Discord keeps, under the names it uses: `topic`, `rate_limit_per_user` and so on. */
  properties: Record<string, unknown>;
}
export type GivenOptions = Record<string, boolean | number | string>;
export interface FakeThread {
  id: Snowflake; parentId: Snowflake; private: boolean; locked: boolean; archived: boolean; createdAt: number; archivedAt: number;
  /** Newest last. */
  messages: FakeMessage[];
  /** Stays as it is when that message is deleted. */
  newest: Snowflake | null;
  owner: Snowflake; pinned: boolean;
}

/** Behaves like Discord as far as the bot uses it, on this computer, with a clock that tests can move. */
export class FakeDiscord {
  readonly guildId = '100' as Snowflake;
  readonly channelId = '200' as Snowflake;
  /** A second channel, which is always an ordinary one. */
  readonly office = { id: '250' as Snowflake, messages: [] as FakeMessage[] };
  /** Those added by `addChannel`, those of further servers too. */
  others: FakeChannel[] = [];
  /** The servers the bot is in. All but the first have only the channels added to them. */
  readonly servers = new Set<Snowflake>([this.guildId]);
  /** Those of them that Discord cannot serve now. */
  readonly outage = new Set<Snowflake>();
  /** The server's special channels, and whether it is a Community server. */
  readonly server = {
    features: [] as string[], afk_channel_id: null as Snowflake | null, system_channel_id: null as Snowflake | null,
    rules_channel_id: null as Snowflake | null, public_updates_channel_id: null as Snowflake | null,
  };
  onboarding = { enabled: false, default_channel_ids: [] as Snowflake[], prompts: [] as { options: { channel_ids: Snowflake[] }[] }[] };
  readonly botId = '300' as Snowflake;
  clientSecret = 'secret-client-secret';
  /** Who a sign-in code stands for. Each works once. */
  readonly signIns = new Map<string, SignedIn>();
  /** The tokens given for sign-in codes, oldest first. */
  readonly signInTokens: string[] = [];
  readonly #signedIn = new Map<string, SignedIn>();
  readonly moderator = '400' as Snowflake;
  readonly member = '500' as Snowflake;
  readonly moderatorRole = '600' as Snowflake;
  /** May manage messages, but not threads. */
  readonly helper = '450' as Snowflake;
  readonly helperRole = '650' as Snowflake;
  /** The token that works. */
  token = 'secret-bot-token';
  /** Whether "Server Members Intent" is switched on for the application. */
  membersAccess = true;
  readonly requests: Seen[] = [];
  /** Newest last. */
  messages: FakeMessage[] = [];
  threads: FakeThread[] = [];
  /** The most archived threads in one answer. */
  threadsPerPage = 100;
  /** Who is banned, with the reason Discord shows. */
  readonly bans = new Map<Snowflake, string | null>();
  readonly memberRoles = new Map<Snowflake, Snowflake[]>([
    [this.moderator, [this.moderatorRole]], [this.helper, [this.helperRole]], [this.member, []], [this.botId, [this.moderatorRole]],
  ]);
  /** Roles besides the three every server here starts with. Tell the bot with `GUILD_ROLE_CREATE`. */
  readonly extraRoles: { id: Snowflake; name: string; position: number; managed: boolean }[] = [];
  /** How many the server has, as Discord tells a bot when it connects. */
  memberCount = 3;
  /** Until when a member is timed out, as Discord writes it. */
  readonly timeouts = new Map<Snowflake, string>();
  /** What each role allows. Changing it tells the bot nothing until `GUILD_ROLE_UPDATE` is dispatched. */
  readonly rolePermissions = new Map<Snowflake, bigint>([
    [this.guildId, bits.view | bits.history | bits.connect], [this.moderatorRole, bits.manage | bits.threads], [this.helperRole, bits.manage],
  ]);
  /** Replies by interaction: the first is the private original, the rest came after it. */
  readonly replies = new Map<string, Reply[]>();
  #publicReplies = new Set<string>();
  /** 15 makes it a forum: it has no messages then, only posts, which are threads. */
  channelType = 0;
  /** Where commands are given: a channel or a thread. */
  commandsIn = this.channelId;
  /** The channel's own rules. Changing them tells the bot nothing until an event is dispatched. */
  overwrites: FakeOverwrite[] = [];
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
      const answer = (await this.intercept(seen)) ?? this.#oauth(seen, request.headers.authorization) ?? (allowed ? this.#answer(seen) : this.#refuse(401, 0));
      response.setHeader('date', new Date(this.now()).toUTCString());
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
      guilds: [...this.servers].map((id) => ({ id, unavailable: true })),
    });
    for (const id of this.servers) if (!this.outage.has(id)) this.dispatch('GUILD_CREATE', this.#guild(id));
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

  /** `at` is the exact moment, instead of `daysOld`. */
  post(count: number, { daysOld = 0, at, type = 0, content = 'hello', pinned = false, by = { id: this.member }, to = this }: {
    daysOld?: number; at?: number; type?: number; content?: string; pinned?: boolean; by?: FakeAuthor; to?: { messages: FakeMessage[] };
  } = {}): Snowflake[] {
    const made = Array.from({ length: count }, () => ({ id: this.#id(at ?? this.now() - daysOld * day), type, content, pinned, author: by }));
    to.messages = [...to.messages, ...made].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    const thread = this.threads.find((one) => one === to);
    if (thread) thread.newest = thread.messages.at(-1)?.id ?? null;
    return made.map((m) => m.id);
  }

  /**
   * A thread with `replies` messages as old as itself. One started `from` a message has that message's ID. In a forum it is a
   * post, whose first message has the ID of the post.
   */
  thread({ daysOld = 0, replies = 0, from, parentId = this.channelId, by = { id: this.member }, ...rest }: {
    daysOld?: number; replies?: number; from?: Snowflake; parentId?: Snowflake; by?: FakeAuthor; private?: boolean; locked?: boolean; archived?: boolean; pinned?: boolean;
  } = {}): FakeThread {
    const at = this.now() - daysOld * day;
    const made: FakeThread = {
      private: false, locked: false, archived: false, pinned: false, ...rest, owner: by.id, id: from ?? this.#id(at), parentId, createdAt: at, archivedAt: at + this.threads.length, messages: [], newest: null,
    };
    this.threads.push(made);
    this.dispatch('THREAD_CREATE', { ...this.#threadStub(made), guild_id: this.#serverOf(parentId) });
    if (this.#typeOf(parentId) === 15) {
      made.messages.push({ id: made.id, type: 0, content: 'first', pinned: false, author: by });
      made.newest = made.id;
    }
    if (from !== undefined) this.post(1, { daysOld, type: 21, to: made });
    if (replies > 0) this.post(replies, { daysOld, to: made });
    return made;
  }

  /** Somebody invites the bot to a further server, or again to one it was in. */
  invite(id: Snowflake): Snowflake {
    this.servers.add(id);
    this.dispatch('GUILD_CREATE', this.#guild(id));
    return id;
  }

  /** The bot is no longer in the server, whoever wanted that. */
  removeBot(id: Snowflake): void {
    this.servers.delete(id);
    this.dispatch('GUILD_DELETE', { id });
  }

  /** The server is out of reach for a while; `servers` still has it. */
  beginOutage(id: Snowflake): void {
    this.outage.add(id);
    this.dispatch('GUILD_DELETE', { id, unavailable: true });
  }
  endOutage(id: Snowflake): void {
    this.outage.delete(id);
    this.dispatch('GUILD_CREATE', this.#guild(id));
  }

  /**
   * A member chatting, as the gateway tells it. Returns what was sent, so that a test can have it delivered again. The text
   * is left out, as Discord does for a bot without the message content intent.
   */
  say(by: Snowflake, { channelId = this.channelId, bot = false, webhook = false }: { channelId?: Snowflake; bot?: boolean; webhook?: boolean } = {}): object {
    const sent = {
      id: this.#id(this.now()), type: 0, channel_id: channelId, guild_id: this.#serverOf(this.threads.find((one) => one.id === channelId)?.parentId ?? channelId),
      author: { id: by, bot }, ...(webhook ? { webhook_id: by } : {}), content: '',
    };
    this.dispatch('MESSAGE_CREATE', sent);
    return sent;
  }

  #threadStub(thread: FakeThread): object {
    return { id: thread.id, parent_id: thread.parentId, type: 11 };
  }

  /** The bot hears of it at once when it is connected. */
  addChannel(name: string, { type = 0, parentId = null, position = this.others.length + 2, overwrites = [], properties = {}, guildId = this.guildId }: Partial<FakeChannel> = {}): FakeChannel {
    const made: FakeChannel = { id: this.#id(this.now()), name, type, parentId, position, overwrites, properties, guildId, messages: [] };
    this.others.push(made);
    this.dispatch('CHANNEL_CREATE', this.otherChannel(made));
    return made;
  }

  /** As when a person does it. */
  removeChannel(gone: FakeChannel): void {
    this.others = this.others.filter((one) => one !== gone);
    this.threads = this.threads.filter((one) => one.parentId !== gone.id);
    this.dispatch('CHANNEL_DELETE', this.otherChannel(gone));
  }

  otherChannel({ messages: _, parentId, overwrites, properties, guildId, ...made }: FakeChannel): object {
    return { ...properties, ...made, guild_id: guildId, parent_id: parentId, permission_overwrites: overwrites };
  }

  #serverOf(channel: Snowflake): Snowflake {
    return this.others.find((one) => one.id === channel)?.guildId ?? this.guildId;
  }

  #channelsOf(server: Snowflake): object[] {
    const added = this.others.filter((one) => one.guildId === server).map((one) => this.otherChannel(one));
    return server === this.guildId ? [this.channel(), this.#officeItself(), ...added] : added;
  }

  #typeOf(id: Snowflake): number | undefined {
    return id === this.channelId ? this.channelType : id === this.office.id ? 0 : this.others.find((one) => one.id === id)?.type;
  }

  dispatch(t: string, d: unknown): void {
    const event: Event = { op: 0, s: this.#events.length + 1, t, d };
    this.#events.push(event);
    for (const socket of this.#ready) socket.send(JSON.stringify(event));
  }

  /** Someone comes in. The same `joinedAt` again is the same join told twice. */
  join(user: Snowflake, { name = 'Newcomer', bot = false, pending = false, joinedAt = new Date(this.now()).toISOString() } = {}): void {
    if (!this.memberRoles.has(user)) this.memberCount += 1;
    this.memberRoles.set(user, this.memberRoles.get(user) ?? []);
    this.dispatch('GUILD_MEMBER_ADD', { guild_id: this.guildId, user: { id: user, username: 'handle', global_name: name, bot }, roles: [], joined_at: joinedAt, pending });
  }

  /** Who is in a voice channel. The bot is told of each move, and of all of them when it connects. */
  readonly voice = new Map<Snowflake, { channelId: Snowflake; bot: boolean }>();

  /** Somebody joins a voice channel, moves to another, or with `null` leaves. The same place again is a change such as muting. */
  inVoice(user: Snowflake, channelId: Snowflake | null, { bot = false } = {}): void {
    if (channelId === null) this.voice.delete(user);
    else this.voice.set(user, { channelId, bot });
    this.dispatch('VOICE_STATE_UPDATE', { guild_id: this.guildId, user_id: user, channel_id: channelId, member: { user: { id: user, username: 'handle', bot }, roles: this.memberRoles.get(user) ?? [] } });
  }

  /** Discord tells the bot no more when someone is kicked or banned than when they leave. */
  leave(user: Snowflake, { name = 'Newcomer', bot = false } = {}): void {
    this.memberRoles.delete(user);
    this.memberCount -= 1;
    this.dispatch('GUILD_MEMBER_REMOVE', { guild_id: this.guildId, user: { id: user, username: 'handle', global_name: name, bot } });
  }

  /** A change to a member: with `pending` false, they have agreed to the server's rules. */
  updateMember(user: Snowflake, { pending = false } = {}): void {
    this.dispatch('GUILD_MEMBER_UPDATE', { guild_id: this.guildId, user: { id: user, username: 'handle' }, roles: this.memberRoles.get(user) ?? [], pending });
  }

  /** Delivers the latest command or press once more, as a new event. */
  repeatInteraction(): void {
    const last = this.#events.findLast((event) => event.t === 'INTERACTION_CREATE');
    if (last) this.dispatch(last.t, last.d);
  }

  command(user: Snowflake, name = 'clear', options: GivenOptions = {}): string {
    const typeOf = (name: string, value: GivenOptions[string]): number => (typeof value === 'boolean' ? 5 : typeof value === 'number' ? 4 : name === 'user' || name === 'member' ? 6 : name === 'channel' ? 7 : 3);
    const given = Object.entries(options).map(([option, value]) => ({ name: option, type: typeOf(option, value), value }));
    // "schedule add" is the subcommand `add` of `schedule`, whose options are then one level down.
    const [command, sub] = name.split(' ');
    const sent = sub === undefined ? given : [{ name: sub, type: 1, ...(given.length > 0 ? { options: given } : {}) }];
    return this.#interact(user, { type: 2, data: { id: '1', name: command, type: 1, ...(sent.length > 0 ? { options: sent } : {}) } });
  }
  press(user: Snowflake, button: string, on: string): string {
    // An update edits the message the button is on, so both interactions share its replies.
    const token = this.#interact(user, { type: 3, data: { custom_id: button, component_type: 2 }, message: { id: '1' } });
    this.replies.set(token, this.replies.get(on) ?? []);
    return token;
  }

  /** Presses a button of a message everyone sees, or with `values` picks those in its list. */
  choose(user: Snowflake, message: Snowflake, id: string, values?: string[]): string {
    return this.#interact(user, { type: 3, data: { custom_id: id, component_type: values ? 3 : 2, ...(values ? { values } : {}) }, message: { id: message } });
  }

  /** A member puts a reaction on a message, or takes it off. `emoji` is one character, or `<:name:id>`. */
  react(user: Snowflake, message: Snowflake, emoji: string, on = true): void {
    const own = /^<a?:(\w+):(\d+)>$/.exec(emoji);
    this.#reaction(user, this.#at(message), own ? `${own[1]}:${own[2]}` : emoji, on);
  }

  /** The emoji on a message, each with who reacted. */
  reactionsOn(message: Snowflake): [string, Snowflake[]][] {
    return [...this.#at(message).reactions ?? []].map(([emoji, users]) => [emoji, [...users].sort()]);
  }

  #at(message: Snowflake): FakeMessage {
    const found = [this, this.office, ...this.others, ...this.threads].flatMap((place) => place.messages).find((one) => one.id === message);
    assert(found, `there is no message ${message}`);
    return found;
  }

  #reaction(user: Snowflake, message: FakeMessage, emoji: string, on: boolean): void {
    message.reactions ??= new Map();
    const users = message.reactions.get(emoji) ?? new Set();
    // What changes nothing is told to nobody.
    if (users.has(user) === on) return;
    if (on) users.add(user);
    else users.delete(user);
    if (users.size > 0) message.reactions.set(emoji, users);
    else message.reactions.delete(emoji);
    const own = /^(\w+):(\d+)$/.exec(emoji);
    const place = [this.office, ...this.others].find((one) => one.messages.includes(message));
    this.dispatch(on ? 'MESSAGE_REACTION_ADD' : 'MESSAGE_REACTION_REMOVE', {
      user_id: user, message_id: message.id, channel_id: place ? place.id : this.channelId, guild_id: place && 'guildId' in place ? place.guildId : this.guildId,
      emoji: own ? { id: own[2], name: own[1] } : { id: null, name: emoji },
      ...(on ? { member: { user: { id: user, bot: user === this.botId }, roles: this.memberRoles.get(user) ?? [] } } : {}),
    });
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
      id, application_id: '900', token, version: 1, guild_id: this.#serverOf(this.commandsIn), channel_id: this.commandsIn,
      channel: { id: this.commandsIn, type: this.#typeOf(this.commandsIn) ?? 11 }, member: { user: { id: user, username: 'Secret Name' }, roles: [] }, ...what,
    });
    return token;
  }

  get #gatewayUrl(): string {
    return this.api.replace('http', 'ws').replace('/api', '');
  }

  /** Only the first server here has anyone in voice channels. */
  #inVoice(id: Snowflake): [Snowflake, { channelId: Snowflake; bot: boolean }][] {
    return id === this.guildId ? [...this.voice] : [];
  }

  #guild(id: Snowflake): object {
    return {
      id, name: 'Server', owner_id: '700', member_count: this.memberCount, ...this.server,
      roles: this.#roles(id),
      channels: this.#channelsOf(id), threads: this.threads.filter((one) => this.#serverOf(one.parentId) === id && !one.archived).map((one) => this.#threadStub(one)), members: [{ user: { id: this.botId }, roles: this.memberRoles.get(this.botId) }, ...this.#inVoice(id).map(([user, { bot }]) => ({ user: { id: user, username: 'handle', bot }, roles: this.memberRoles.get(user) ?? [] }))],
      voice_states: this.#inVoice(id).map(([user, { channelId }]) => ({ user_id: user, channel_id: channelId })),
    };
  }

  /** The same in every server. */
  #roles(server: Snowflake): object[] {
    return [
      { ...this.role(this.guildId, '@everyone', 0), id: server },
      this.role(this.moderatorRole, 'Moderator', 1),
      this.role(this.helperRole, 'Helper', 2),
      ...this.extraRoles.map((one) => ({ ...this.role(one.id, one.name, one.position), managed: one.managed })),
    ];
  }

  role(id: Snowflake, name: string, position: number): object {
    return { id, name, position, permissions: String(this.rolePermissions.get(id) ?? 0n), managed: false };
  }

  #botMay(bit: bigint): boolean {
    const roles = [this.guildId, ...(this.memberRoles.get(this.botId) ?? [])];
    return roles.some((role) => ((this.rolePermissions.get(role) ?? 0n) & bit) !== 0n);
  }

  channel(): object {
    return { id: this.channelId, guild_id: this.guildId, name: 'general', type: this.channelType, position: 0, permission_overwrites: this.overwrites };
  }

  #officeItself(): object {
    return { id: this.office.id, guild_id: this.guildId, name: 'office', type: 0, position: 1, permission_overwrites: [] };
  }

  async #read(request: IncomingMessage): Promise<Seen> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    let text = Buffer.concat(chunks).toString();
    let file: Seen['file'] = null;
    const type = request.headers['content-type'] ?? '';
    if (type.startsWith('multipart/form-data')) {
      const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': type } }).formData();
      text = String(form.get('payload_json'));
      const attached = form.get('files[0]');
      if (attached instanceof File) file = { name: attached.name, text: await attached.text() };
    }
    const body = text === '' ? null : type.startsWith('application/x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(text)) : JSON.parse(text);
    const given = request.headers['x-audit-log-reason'];
    const reason = typeof given === 'string' ? decodeURIComponent(given) : null;
    return { method: request.method ?? '', path: (request.url ?? '').replace('/api/v10', ''), body, at: performance.now(), file, reason };
  }

  #refuse(status: number, code: number): Answer {
    return { status, body: { code, message: 'refused' } };
  }

  /** What Discord answers while someone signs in: those requests carry no bot token. Null for all others. */
  #oauth({ path, body }: Seen, authorization = ''): Answer | null {
    if (path === '/oauth2/token') {
      const form = body as Record<string, string>;
      if (form.client_secret !== this.clientSecret || form.client_id !== '900') return { status: 401, body: { error: 'invalid_client' } };
      const who = this.signIns.get(form.code ?? '');
      this.signIns.delete(form.code ?? '');
      if (!who || form.grant_type !== 'authorization_code') return { status: 400, body: { error: 'invalid_grant' } };
      const token = `sign-in-token-${this.signInTokens.length + 1}`;
      this.signInTokens.push(token);
      this.#signedIn.set(token, who);
      return { status: 200, body: { access_token: token, token_type: 'Bearer', expires_in: 604800, refresh_token: `again-${token}`, scope: 'identify guilds' } };
    }
    if (!authorization.startsWith('Bearer ')) return null;
    const who = this.#signedIn.get(authorization.slice('Bearer '.length));
    if (!who) return this.#refuse(401, 0);
    if (path === '/users/@me') return { status: 200, body: { id: who.userId, username: 'Secret Name' } };
    if (path === '/users/@me/guilds') return { status: 200, body: who.guildIds.map((id) => ({ id, name: 'Server' })) };
    return this.#refuse(401, 0);
  }

  #answer({ method, path, body, file, reason }: Seen): Answer {
    const url = new URL(path, 'http://discord');
    const parts = url.pathname.split('/').slice(1);
    const [kind, id, what, last] = parts;
    if (url.pathname === '/gateway/bot') {
      return { status: 200, body: { url: this.#gatewayUrl, shards: 1, session_start_limit: { total: 1000, remaining: 999, reset_after: 0, max_concurrency: 1 } } };
    }
    if (kind === 'applications') return { status: 200, body: [] };
    if (kind === 'interactions') {
      // The acknowledgement says whether the reply to come is one everyone sees.
      const ack = body as { type?: number; data?: { flags?: number } } | undefined;
      if (ack?.type === 5 && ack.data?.flags !== 64) this.#publicReplies.add(what ?? '');
      return { status: 204 };
    }
    if (kind === 'webhooks') {
      const replies = this.replies.get(what ?? '');
      if (!replies) return this.#refuse(404, 10015);
      if (this.expired.has(what ?? '')) return this.#refuse(401, 50027);
      const sent = body as { content: string; attachments?: unknown[]; flags?: number; components: { components: { custom_id: string; label: string }[] }[] };
      if (sent.content.length > 2000) return this.#refuse(400, 50035);
      const reply: Reply = {
        // An edit that names no attachments leaves the earlier file where it is.
        file: file ?? (method === 'PATCH' && sent.attachments === undefined ? (replies[0]?.file ?? null) : null),
        text: sent.content, private: method === 'PATCH' ? !this.#publicReplies.has(what ?? '') : sent.flags === 64,
        buttons: sent.components.flatMap((row) => row.components.map((b) => ({ id: b.custom_id, label: b.label }))),
      };
      if (method === 'PATCH') replies[0] = reply;
      else replies.push(reply);
      return { status: 200, body: { id: '1' } };
    }
    if (kind === 'users') {
      if (!this.servers.has(last as Snowflake)) return this.#refuse(404, 10004);
      this.removeBot(last as Snowflake);
      return { status: 204 };
    }
    if (kind === 'guilds' && !this.servers.has(id as Snowflake)) return this.#refuse(404, 10004);
    if (kind === 'channels' && !this.servers.has(this.#serverOf(id as Snowflake))) return this.#refuse(403, 50001);
    if (kind === 'guilds' && what === 'members') {
      if (parts[4] === 'roles') return this.#memberRole(method, last as Snowflake, parts[5] as Snowflake);
      return this.#member(method, last as Snowflake, body);
    }
    if (kind === 'guilds' && what === 'bans') return this.#ban(method, last as Snowflake, reason);
    if (kind === 'guilds' && what === 'roles') return { status: 200, body: this.#roles(id as Snowflake) };
    if (kind === 'guilds' && what === 'threads') return { status: 200, body: { threads: this.threads.filter((one) => !one.archived && this.#serverOf(one.parentId) === id).map((one) => this.#thread(one)), members: [] } };
    if (kind === 'guilds' && what === 'onboarding') return { status: 200, body: { guild_id: id, mode: 0, ...this.onboarding } };
    if (kind === 'guilds' && what === 'channels') {
      return method === 'POST' ? this.#create(id as Snowflake, body) : { status: 200, body: this.#channelsOf(id as Snowflake) };
    }
    const thread = kind === 'channels' ? this.threads.find((one) => one.id === id) : undefined;
    // A thread has the ID of the message it was started from, never that of its channel.
    const inOffice = id === this.office.id;
    const other = this.others.find((one) => one.id === id);
    const place = thread ?? other ?? (inOffice ? this.office : this);
    if (kind === 'channels' && place === this && id !== this.channelId) return this.#refuse(404, 10003);
    if (thread && what === undefined) return this.#threadItself(method, thread, body);
    if (other && what === undefined) return this.#channelItself(method, other, body);
    if (kind === 'channels' && what === undefined) return { status: 200, body: inOffice ? this.#officeItself() : this.channel() };
    if (!thread && [4, 15].includes(this.#typeOf(id as Snowflake) ?? 0) && what === 'messages') return this.#refuse(400, 50024);
    if (kind === 'channels' && what === 'threads') return this.#archivedThreads(id as Snowflake, parts.at(-1) === 'private', url.searchParams);
    // Discord lets messages in an archived thread be deleted, unless it is locked too.
    const closed = thread?.archived && thread.locked;
    if (closed && (method === 'DELETE' || last === 'bulk-delete')) return this.#refuse(400, 50083);
    if (this.channelType === 2 && what === 'messages' && !this.#botMay(bits.connect)) return this.#refuse(403, 50001);
    if (kind === 'channels' && last === 'bulk-delete') return this.#bulkDelete((body as { messages: Snowflake[] }).messages, place);
    if (kind === 'channels' && what === 'messages' && (method === 'POST' || method === 'PATCH')) {
      const { content, components } = body as { content: string; components?: FakeRow[] };
      const id = method === 'POST' ? this.post(1, { content, by: { id: this.botId, bot: true }, to: place })[0] : last;
      const found = place.messages.find((m) => m.id === id);
      if (!found) return this.#refuse(404, 10008);
      found.content = content;
      if (components) found.components = components;
      return { status: 200, body: { id: found.id } };
    }
    if (kind === 'channels' && method === 'GET') {
      // Discord shows an empty channel, not an error, to whoever may not read its history.
      const hidden = (other ?? this).overwrites.some((o) => (BigInt(o.deny) & bits.history) !== 0n);
      if (last === 'pins') return { status: 200, body: { items: hidden ? [] : place.messages.filter((m) => m.pinned).map((message) => ({ pinned_at: '', message })), has_more: false } };
      if (hidden) return last === undefined ? { status: 200, body: [] } : this.#refuse(403, 50001);
      const shown = ({ author: { webhook, ...author }, ...m }: FakeMessage): object => ({
        ...m, channel_id: id, author: { ...author, username: 'Secret Name' }, ...(webhook ? { webhook_id: author.id } : {}),
      });
      if (last !== undefined) {
        const one = place.messages.find((m) => m.id === last);
        return one ? { status: 200, body: shown(one) } : this.#refuse(404, 10008);
      }
      const before = BigInt(url.searchParams.get('before') ?? 2n ** 64n);
      const page = place.messages.filter((m) => BigInt(m.id) < before).slice(-Number(url.searchParams.get('limit') ?? 50));
      return { status: 200, body: page.reverse().map(shown) };
    }
    if (kind === 'channels' && what === 'messages' && parts[4] === 'reactions') {
      const found = place.messages.find((m) => m.id === last);
      if (!found) return this.#refuse(404, 10008);
      const emoji = decodeURIComponent(parts[5] as string);
      // Everyone's reactions with one emoji.
      if (parts[6] === undefined) {
        if (!this.#botMay(bits.manage)) return this.#refuse(403, 50013);
        for (const one of [...found.reactions?.get(emoji) ?? []]) this.#reaction(one, found, emoji, false);
        return { status: 204 };
      }
      const user = parts[6] === '@me' ? this.botId : parts[6] as Snowflake;
      // Discord keeps 20 different emoji on one message.
      if (method === 'PUT' && !found.reactions?.has(emoji) && (found.reactions?.size ?? 0) >= 20) return this.#refuse(400, 30010);
      if (method === 'PUT' && !this.#botMay(bits.react)) return this.#refuse(403, 50013);
      if (user !== this.botId && !this.#botMay(bits.manage)) return this.#refuse(403, 50013);
      this.#reaction(user, found, emoji, method === 'PUT');
      return { status: 204 };
    }
    if (kind === 'channels' && method === 'DELETE') {
      const found = place.messages.find((m) => m.id === last);
      if (!found) return this.#refuse(404, 10008);
      if (systemTypes.has(found.type)) return this.#refuse(403, 50021);
      place.messages = place.messages.filter((m) => m !== found);
      return { status: 204 };
    }
    return this.#refuse(404, 0);
  }

  #member(method: string, user: Snowflake, body: unknown): Answer {
    const roles = this.memberRoles.get(user);
    if (!roles) return this.#refuse(404, 10007);
    if (method !== 'GET' && !this.#botMay(method === 'DELETE' ? bits.kick : bits.moderate)) return this.#refuse(403, 50013);
    if (method === 'DELETE') {
      this.memberRoles.delete(user);
      this.timeouts.delete(user);
      return { status: 204 };
    }
    if (method === 'PATCH') {
      const until = (body as { communication_disabled_until: string | null }).communication_disabled_until;
      if (until === null) this.timeouts.delete(user);
      else this.timeouts.set(user, until);
    }
    return { status: 200, body: { user: { id: user, username: 'handle' }, roles, communication_disabled_until: this.timeouts.get(user) ?? null } };
  }

  /** Only a role below the bot's own highest can be given, and no managed one. */
  #memberRole(method: string, user: Snowflake, role: Snowflake): Answer {
    const roles = this.memberRoles.get(user);
    if (!roles) return this.#refuse(404, 10007);
    const all = this.#roles(this.guildId) as { id: Snowflake; position: number; managed: boolean }[];
    const found = all.find((one) => one.id === role);
    if (!found) return this.#refuse(404, 10011);
    const highest = Math.max(0, ...(this.memberRoles.get(this.botId) ?? []).map((mine) => all.find((one) => one.id === mine)?.position ?? 0));
    if (!this.#botMay(1n << 28n) || found.managed || found.position >= highest) return this.#refuse(403, 50013);
    if (method === 'PUT' && !roles.includes(role)) this.memberRoles.set(user, [...roles, role]);
    if (method === 'DELETE') this.memberRoles.set(user, roles.filter((one) => one !== role));
    return { status: 204 };
  }

  #ban(method: string, user: Snowflake, reason: string | null): Answer {
    if (!this.#botMay(bits.ban)) return this.#refuse(403, 50013);
    if (method === 'PUT') {
      // Discord keeps the first reason of someone it has banned already.
      if (!this.bans.has(user)) this.bans.set(user, reason);
      this.memberRoles.delete(user);
      this.timeouts.delete(user);
      return { status: 204 };
    }
    if (!this.bans.has(user)) return this.#refuse(404, 10026);
    if (method === 'DELETE') {
      this.bans.delete(user);
      return { status: 204 };
    }
    return { status: 200, body: { reason: this.bans.get(user), user: { id: user } } };
  }

  #create(guildId: Snowflake, body: unknown): Answer {
    if (!this.#botMay(bits.channels)) return this.#refuse(403, 50013);
    const { name, type, parent_id: parentId, position, permission_overwrites: overwrites, ...properties } = body as {
      name: string; type: number; parent_id: Snowflake | null; position: number; permission_overwrites: FakeOverwrite[]; [property: string]: unknown;
    };
    return { status: 201, body: this.otherChannel(this.addChannel(name, { type, parentId, position, overwrites, properties, guildId })) };
  }

  #channelItself(method: string, one: FakeChannel, body: unknown): Answer {
    if (method !== 'GET' && !this.#botMay(bits.channels)) return this.#refuse(403, 50013);
    if (method === 'DELETE') this.removeChannel(one);
    if (method === 'PATCH') {
      Object.assign(one, body);
      this.dispatch('CHANNEL_UPDATE', this.otherChannel(one));
    }
    return { status: 200, body: this.otherChannel(one) };
  }

  #thread(one: FakeThread): object {
    return {
      id: one.id, guild_id: this.#serverOf(one.parentId), parent_id: one.parentId, owner_id: one.owner, name: 'Secret Thread', type: one.private ? 12 : 11, flags: one.pinned ? 2 : 0, last_message_id: one.newest,
      thread_metadata: {
        archived: one.archived, locked: one.locked, auto_archive_duration: 60, archive_timestamp: new Date(one.archivedAt).toISOString(),
        create_timestamp: new Date(one.createdAt).toISOString(),
      },
    };
  }

  #threadItself(method: string, one: FakeThread, body: unknown): Answer {
    if (method !== 'GET' && !this.#botMay(bits.threads)) return this.#refuse(403, 50013);
    if (method === 'DELETE') this.threads = this.threads.filter((other) => other !== one);
    if (method === 'PATCH') {
      one.archived = (body as { archived: boolean }).archived;
      one.archivedAt = this.now();
    }
    return { status: 200, body: this.#thread(one) };
  }

  /** Those archived last come first. */
  #archivedThreads(parentId: Snowflake, hidden: boolean, query: URLSearchParams): Answer {
    if (hidden && !this.#botMay(bits.threads)) return this.#refuse(403, 50013);
    const before = Date.parse(query.get('before') ?? '9999-01-01T00:00:00Z');
    const limit = Math.min(Number(query.get('limit') ?? 50), this.threadsPerPage);
    const found = this.threads.filter((one) => one.archived && one.private === hidden && one.parentId === parentId && one.archivedAt < before)
      .sort((a, b) => b.archivedAt - a.archivedAt);
    return { status: 200, body: { threads: found.slice(0, limit).map((one) => this.#thread(one)), members: [], has_more: found.length > limit } };
  }

  #bulkDelete(ids: Snowflake[], place: { messages: FakeMessage[] }): Answer {
    if (ids.length < 2 || ids.length > 100 || new Set(ids).size !== ids.length) return this.#refuse(400, 50035);
    if (ids.some((id) => BigInt(id) < BigInt(snowflakeAt((this.now() - 14 * day) as Millis)))) return this.#refuse(400, 50034);
    place.messages = place.messages.filter((m) => !ids.includes(m.id));
    return { status: 204 };
  }
}
