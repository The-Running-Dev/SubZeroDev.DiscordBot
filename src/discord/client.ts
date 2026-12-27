import { type SessionInfo, WebSocketManager, WebSocketShardEvents } from '@discordjs/ws';
import {
  type APIChannel, type APIGuildMember, type APIInteraction, type APIMessage, type APIRole, ApplicationCommandType, ApplicationIntegrationType, ButtonStyle, ComponentType,
  GatewayCloseCodes, GatewayDispatchEvents, type GatewayDispatchPayload, GatewayIntentBits, InteractionContextType, InteractionResponseType, InteractionType,
  MessageFlags, MessageType, type RESTPostAPIWebhookWithTokenJSONBody, Routes,
} from 'discord-api-types/v10';
import { type ChannelId, fail, type GuildId, type Log, type MessageId, type Millis, ok, parseSnowflake, type Result, type Snowflake, timeOf, type UserId } from '../core/index.ts';
import { channelView, memberView, Picture, rolesView } from './picture.ts';
import { createRest } from './rest.ts';
import type { DiscordError, FreshChannel, GuildView, MemberView, MessageView, OutgoingMessage } from './views.ts';

export type Lane = 'interactive' | 'events' | 'background';
export type Purpose = 'clearing';
type Answer<T> = Promise<Result<T, DiscordError>>;

export interface DiscordRequests {
  /** Newest first, only messages older than `before`. */
  listMessages(c: ChannelId, before: Snowflake, limit: number): Answer<MessageView[]>;
  /** 2–100 different IDs, all younger than 14 days. A failed delete is not sent again once `halt` aborts. */
  bulkDelete(c: ChannelId, ids: MessageId[], reason: string, halt?: AbortSignal): Answer<void>;
  deleteMessage(c: ChannelId, id: MessageId, reason: string, halt?: AbortSignal): Answer<void>;
  /** An ordinary message everyone in the channel can read. Never tried twice, because it could then appear twice. */
  post(c: ChannelId, message: OutgoingMessage): Answer<MessageId>;
  edit(c: ChannelId, id: MessageId, message: OutgoingMessage): Answer<void>;
}

/** A command or a button press. Discord is told within its 3 seconds that the bot is working on it. */
export interface InteractionView {
  id: Snowflake; guildId: GuildId; channelId: ChannelId; userId: UserId;
  what: { kind: 'command'; name: string } | { kind: 'choice'; id: string };
  /** Sets the private reply; for a choice, the message it was made on. Fails once Discord stops allowing edits. */
  update(message: OutgoingMessage): Answer<void>;
  /** Sends one more private message and leaves the first as it is. */
  tell(message: OutgoingMessage): Answer<void>;
}

/** Without `neededPermissions`, Discord shows the command to everyone. */
export interface CommandDefinition { name: string; description: string; neededPermissions: bigint | null }

export interface DiscordEvents {
  /** Discord will not let the bot in, and trying again would not help. Comes once; the bot makes no further attempt. */
  refused: DiscordError;
  ready: { guildIds: GuildId[] };
  guildJoined: { guildId: GuildId };
  interaction: InteractionView;
}
type Handlers = { [K in keyof DiscordEvents]: ((event: DiscordEvents[K]) => Promise<void>)[] };

export type ConnectionStatus = 'connecting' | 'ready' | 'reconnecting' | 'refused';

export interface DiscordClient {
  connect(): Answer<void>;
  /** At once, nothing waits for its turn any more and nothing is sent again. */
  disconnect(): Promise<void>;
  status(): ConnectionStatus;
  /** Discord's clock, as shown by the latest interaction. */
  serverTime(): Millis;
  guild(id: GuildId): GuildView | null;
  /** Asks Discord, not memory. */
  fetchMember(guild: GuildId, user: UserId): Answer<MemberView>;
  /** Asks Discord, not memory. */
  freshChannel(guild: GuildId, channel: ChannelId): Answer<FreshChannel>;
  registerCommands(commands: CommandDefinition[]): Answer<void>;
  /** The handler is entered before anything else happens, so `serverTime()` read at its start is the moment of the event. */
  on<K extends keyof DiscordEvents>(event: K, handler: (e: DiscordEvents[K]) => Promise<void>): void;
  requests(guild: GuildId, lane: Lane, purpose: Purpose): DiscordRequests;
}

const undeletable = new Set<MessageType>([
  MessageType.RecipientAdd, MessageType.RecipientRemove, MessageType.Call, MessageType.ChannelNameChange, MessageType.ChannelIconChange,
  MessageType.ThreadStarterMessage,
]);

/** The reasons for closing a connection after which Discord wants no new attempt. */
function refusalFor(closeCode: number): DiscordError | null {
  if (closeCode === GatewayCloseCodes.AuthenticationFailed) return { module: 'discord', code: 'badToken' };
  if (closeCode === GatewayCloseCodes.DisallowedIntents) return { module: 'discord', code: 'accessNotEnabled', which: 'serverMembers' };
  return closeCode >= GatewayCloseCodes.InvalidShard && closeCode <= GatewayCloseCodes.InvalidIntents ? { module: 'discord', code: 'rejected', discordCode: closeCode } : null;
}

const buttonsInRow = 5;

function messageBody(m: OutgoingMessage): RESTPostAPIWebhookWithTokenJSONBody {
  const choices = m.choices ?? [];
  return {
    content: m.text,
    allowed_mentions: { parse: [] },
    components: Array.from({ length: Math.ceil(choices.length / buttonsInRow) }, (_, row) => ({
      type: ComponentType.ActionRow,
      components: choices.slice(row * buttonsInRow, (row + 1) * buttonsInRow).map((c) => ({
        type: ComponentType.Button, custom_id: c.id, label: c.label, style: c.danger ? ButtonStyle.Danger : ButtonStyle.Secondary,
      })),
    })),
  };
}

const repeatWindow = 10 * 60_000;

/** Discord can deliver an event twice, for one when a dropped connection resumes. Answers true for the first time only. */
function createRepeatFilter(): (event: GatewayDispatchPayload, shard: number) => boolean {
  const interactions = new Map<string, number>();
  const last = new Map<number, number>();
  return (event, shard) => {
    // Numbers only grow within one session, and READY starts a new one.
    if (event.t !== GatewayDispatchEvents.Ready && event.s <= (last.get(shard) ?? 0)) return false;
    last.set(shard, event.s);
    if (event.t !== GatewayDispatchEvents.InteractionCreate) return true;
    const now = performance.now();
    for (const [id, at] of interactions) {
      if (now - at < repeatWindow) break;
      interactions.delete(id);
    }
    if (interactions.has(event.d.id)) return false;
    interactions.set(event.d.id, now);
    return true;
  };
}

const nothing = (result: Result<unknown, DiscordError>): Result<void, DiscordError> => (result.ok ? ok(undefined) : result);

export function createDiscord({ token, api, log }: { token: string; api?: string; log: Log }): DiscordClient {
  const { rest, send, stop } = createRest({ token, api, log, onBadToken: () => refuse({ module: 'discord', code: 'badToken' }) });
  const sessions = new Map<number, SessionInfo | null>();
  let stopping = false;
  const gateway = new WebSocketManager({
    token, intents: GatewayIntentBits.Guilds | GatewayIntentBits.GuildMembers, rest,
    // The library waits a moment before it replaces a dropped connection, and `destroy` does nothing during that wait.
    // It asks for the session right before connecting, so not answering is what keeps a stopped bot from connecting again.
    retrieveSessionInfo: (shard) => (stopping ? new Promise<never>(() => {}) : (sessions.get(shard) ?? null)),
    updateSessionInfo: (shard, session) => void sessions.set(shard, session),
  });
  const picture = new Picture();
  const firstTime = createRepeatFilter();
  const handlers: Handlers = { refused: [], ready: [], guildJoined: [], interaction: [] };
  const refusal = Promise.withResolvers<Result<never, DiscordError>>();
  let status: ConnectionStatus = 'connecting';
  let applicationId = '0' as Snowflake;
  let guildsAtReady = new Set<string>();
  let clock = { discord: Date.now(), local: performance.now() };

  function emit<K extends keyof DiscordEvents>(event: K, value: DiscordEvents[K]): void {
    for (const handler of handlers[event]) {
      handler(value).catch((problem: unknown) => {
        log('error', 'discord.handlerFailed', { event, problem: problem instanceof Error ? (problem.stack ?? problem.message) : typeof problem });
      });
    }
  }

  function refuse(reason: DiscordError): void {
    if (status === 'refused' || stopping) return;
    status = 'refused';
    stopping = true;
    refusal.resolve(fail(reason));
    emit('refused', reason);
    void Promise.resolve(gateway.destroy()).catch(() => undefined);
  }

  function interaction(data: APIInteraction): InteractionView | null {
    const id = parseSnowflake(data.id);
    if (id === null) return null;
    clock = { discord: timeOf(id), local: performance.now() };
    if (data.guild_id === undefined || data.member === undefined || data.channel === undefined) return null;
    let what: InteractionView['what'];
    if (data.type === InteractionType.ApplicationCommand && data.data.type === ApplicationCommandType.ChatInput) what = { kind: 'command', name: data.data.name };
    else if (data.type === InteractionType.MessageComponent) what = { kind: 'choice', id: data.data.custom_id };
    else return null;

    const acknowledged = send('post', Routes.interactionCallback(data.id, data.token), {
      auth: false,
      body: what.kind === 'command'
        ? { type: InteractionResponseType.DeferredChannelMessageWithSource, data: { flags: MessageFlags.Ephemeral } }
        : { type: InteractionResponseType.DeferredMessageUpdate },
    });
    // Whoever replies sees a failure; until then it must not count as unhandled, which would stop the program.
    acknowledged.catch(() => undefined);
    return {
      id, guildId: data.guild_id as GuildId, channelId: data.channel.id as ChannelId, userId: data.member.user.id as UserId, what,
      async update(message) {
        const first = await acknowledged;
        if (!first.ok) return first;
        return nothing(await send('patch', Routes.webhookMessage(applicationId, data.token, '@original'), { auth: false, body: messageBody(message), repeatable: true }));
      },
      async tell(message) {
        const first = await acknowledged;
        if (!first.ok) return first;
        return nothing(await send('post', Routes.webhook(applicationId, data.token), { auth: false, body: { ...messageBody(message), flags: MessageFlags.Ephemeral } }));
      },
    };
  }

  function dispatch(event: GatewayDispatchPayload, shard: number): void {
    if (!firstTime(event, shard)) return;
    picture.apply(event);
    if (event.t === GatewayDispatchEvents.Ready) {
      applicationId = event.d.application.id as Snowflake;
      guildsAtReady = new Set(event.d.guilds.map((g) => g.id));
      emit('ready', { guildIds: [...guildsAtReady] as GuildId[] });
    } else if (event.t === GatewayDispatchEvents.GuildCreate && !event.d.unavailable && !guildsAtReady.has(event.d.id)) {
      emit('guildJoined', { guildId: event.d.id as GuildId });
    } else if (event.t === GatewayDispatchEvents.InteractionCreate) {
      const view = interaction(event.d);
      if (view) emit('interaction', view);
    }
  }
  gateway.on(WebSocketShardEvents.Dispatch, dispatch);
  gateway.on(WebSocketShardEvents.Closed, (code) => {
    log('warn', 'discord.connectionClosed', { code });
    if (status === 'ready') status = 'reconnecting';
    const reason = refusalFor(code);
    if (reason) refuse(reason);
  });
  const connected = (event: string) => (): void => {
    log('info', event);
    if (status !== 'refused') status = 'ready';
  };
  gateway.on(WebSocketShardEvents.Ready, connected('discord.ready'));
  gateway.on(WebSocketShardEvents.Resumed, connected('discord.resumed'));
  gateway.on(WebSocketShardEvents.Error, (problem) => {
    // After a refusal the library repeats in its own words what `refused` already said.
    if (status !== 'refused') log('error', 'discord.connectionError', { problem: problem.message });
  });

  const requests: DiscordRequests = {
    async listMessages(c, before, limit) {
      const found = await send<APIMessage[]>('get', Routes.channelMessages(c), { query: new URLSearchParams({ before, limit: String(limit) }) });
      return found.ok ? ok(found.value.map((m): MessageView => ({ id: m.id as MessageId, deletable: !undeletable.has(m.type) }))) : found;
    },
    async bulkDelete(c, ids, reason, halt) {
      return nothing(await send('post', Routes.channelBulkDelete(c), { body: { messages: ids }, reason, repeatable: true, halt }));
    },
    async deleteMessage(c, id, reason, halt) {
      return nothing(await send('delete', Routes.channelMessage(c, id), { reason, halt }));
    },
    async post(c, message) {
      const posted = await send<APIMessage>('post', Routes.channelMessages(c), { body: messageBody(message) });
      return posted.ok ? ok(posted.value.id as MessageId) : posted;
    },
    async edit(c, id, message) {
      return nothing(await send('patch', Routes.channelMessage(c, id), { body: messageBody(message), repeatable: true }));
    },
  };

  return {
    async connect() {
      const information = await send('get', Routes.gatewayBot());
      if (!information.ok) return information;
      try {
        // The library's own promise never settles when Discord refuses the bot.
        return await Promise.race([gateway.connect().then(() => ok(undefined)), refusal.promise]);
      } catch (problem) {
        if (status === 'refused') return refusal.promise;
        log('error', 'discord.connectFailed', { problem: problem instanceof Error ? problem.name : typeof problem });
        return fail({ module: 'discord', code: 'unavailable', mayHaveHappened: false });
      }
    },
    async disconnect() {
      stopping = true;
      stop();
      await gateway.destroy();
    },
    status: () => status,
    serverTime: () => Math.trunc(clock.discord + (performance.now() - clock.local)) as Millis,
    guild: (id) => picture.guild(id),
    async fetchMember(guild, user) {
      const found = await send<APIGuildMember>('get', Routes.guildMember(guild, user));
      return found.ok ? ok(memberView(user, found.value)) : found;
    },
    async freshChannel(guild, id) {
      const self = picture.guild(guild)?.self.userId;
      if (self === undefined) return fail({ module: 'discord', code: 'unavailable', mayHaveHappened: false });
      const [channel, roles, member] = await Promise.all([
        send<APIChannel>('get', Routes.channel(id)), send<APIRole[]>('get', Routes.guildRoles(guild)), send<APIGuildMember>('get', Routes.guildMember(guild, self)),
      ]);
      if (!channel.ok) return channel;
      if (!roles.ok) return roles;
      if (!member.ok) return member;
      return ok({ channel: channelView(channel.value), roles: rolesView(roles.value), self: memberView(self, member.value) });
    },
    async registerCommands(commands) {
      return nothing(await send('put', Routes.applicationCommands(applicationId), {
        repeatable: true,
        body: commands.map((c) => ({
          type: ApplicationCommandType.ChatInput, name: c.name, description: c.description,
          default_member_permissions: c.neededPermissions?.toString() ?? null,
          contexts: [InteractionContextType.Guild], integration_types: [ApplicationIntegrationType.GuildInstall],
        })),
      }));
    },
    on(event, handler) {
      handlers[event].push(handler);
    },
    // One order for all requests is enough until automatic work competes with commands.
    requests: () => requests,
  };
}
