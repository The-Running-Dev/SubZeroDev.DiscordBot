import { type SessionInfo, WebSocketManager, WebSocketShardEvents } from '@discordjs/ws';
import {
  type APIChannel, type APIGuildMember, type APIInteraction, type APIMessage, type APIRole, type APIThreadChannel,
  type APIUser, ApplicationCommandOptionType, ApplicationCommandType, ApplicationIntegrationType, ChannelFlags, ChannelType, GatewayCloseCodes,
  GatewayDispatchEvents, type GatewayDispatchPayload, GatewayIntentBits, InteractionContextType, InteractionResponseType, InteractionType,
  MessageFlags, MessageType, type RESTGetAPIChannelMessagesPinsResult, type RESTGetAPIChannelThreadsArchivedPublicResult,
  type RESTGetAPICurrentUserGuildsResult, type RESTGetAPIGuildOnboardingResult, type RESTGetAPIGuildThreadsResult, RESTJSONErrorCodes,
  type RESTPostOAuth2AccessTokenResult, Routes,
} from 'discord-api-types/v10';
import { type ChannelId, fail, type GuildId, type Log, type MessageId, type Millis, ok, type Page, parseSnowflake, type Result, type RoleId, type Snowflake, timeOf, type UserId } from '../core/index.ts';
import type { Lane } from './lanes.ts';
import { requestFor, withoutFile } from './message.ts';
import { channelView, memberView, Picture, rolesView, userName } from './picture.ts';
import type { Purpose } from './refusals.ts';
import { createRest, type Limits, type Send } from './rest.ts';
import { bodyOf, snapshotOf } from './snapshot.ts';
import type { ChannelSnapshot, DiscordError, FreshChannel, GuildView, MemberView, MessageView, OutgoingMessage, ThreadView, VoicePresence } from './views.ts';

export type ThreadSet = 'active' | 'archivedPublic' | 'archivedPrivate';
/** Only the letters and digits of a name. */
const plain = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');
type Answer<T> = Promise<Result<T, DiscordError>>;

export interface DiscordRequests {
  /** Newest first, only messages older than `before`. */
  listMessages(c: ChannelId, before: Snowflake, limit: number): Answer<MessageView[]>;
  /** 2–100 different IDs, all younger than 14 days. A failed delete is not sent again once `halt` aborts. */
  bulkDelete(c: ChannelId, ids: MessageId[], reason: string, halt?: AbortSignal): Answer<void>;
  deleteMessage(c: ChannelId, id: MessageId, reason: string, halt?: AbortSignal): Answer<void>;
  /** `before` is the `next` of the page before. */
  listThreads(parent: ChannelId, set: ThreadSet, before: string | null): Answer<Page<ThreadView>>;
  getThread(id: ChannelId): Answer<ThreadView>;
  /** Who wrote the first message of a post in a forum. Null when that message is gone. */
  threadStarter(id: ChannelId): Answer<{ authorId: UserId; fromBot: boolean } | null>;
  setThreadArchived(id: ChannelId, archived: boolean, reason: string): Answer<void>;
  /** Without Read Message History the answer is always false. */
  hasPins(c: ChannelId): Answer<boolean>;
  /**
   * Also for a thread. Never sent again by itself, because what is in it may have changed meanwhile. `stillWanted` is asked
   * when the deletion is next in line, and its reads do not wait behind clears; when it answers false nothing is deleted.
   */
  deleteChannel(id: ChannelId, reason: string, stillWanted?: (read: (id: ChannelId) => Answer<ChannelSnapshot>) => Promise<boolean>): Answer<void>;
  /** Everything a new channel needs to be like this one. Fails with `notFound` when the channel is gone. */
  snapshotChannel(id: ChannelId): Answer<ChannelSnapshot>;
  /** Never tried twice, because there could then be two. */
  createChannel(like: ChannelSnapshot, name: string, reason: string, halt?: AbortSignal): Answer<ChannelId>;
  renameAndPlace(id: ChannelId, name: string, position: number, reason: string): Answer<void>;
  setTimeout(user: UserId, until: Millis, reason: string): Answer<void>;
  clearTimeout(user: UserId, reason: string): Answer<void>;
  setSlowMode(c: ChannelId, seconds: number, reason: string): Answer<void>;
  /** Giving a role the member already has changes nothing. */
  addRole(user: UserId, role: RoleId, reason: string): Answer<void>;
  /** Taking a role the member does not have changes nothing. */
  removeRole(user: UserId, role: RoleId, reason: string): Answer<void>;
  /** Never sent again by itself: the person may have come back meanwhile. */
  kick(user: UserId, reason: string): Answer<void>;
  /** The user need not be a member. Banning someone already banned changes nothing, the reason included. */
  ban(user: UserId, reason: string): Answer<void>;
  unban(user: UserId, reason: string): Answer<void>;
  /** Null when the user is not banned. */
  getBan(user: UserId): Answer<{ reason: string | null } | null>;
  /** Asks Discord. Compares only letters and digits and ignores case, because Discord may change a channel's name. */
  findChannelsByTag(tag: string, createdAfter: Millis): Answer<ChannelId[]>;
  /** The channels new members are shown or can pick. */
  onboardingChannels(): Answer<ChannelId[]>;
  /** An ordinary message everyone in the channel can read. Never tried twice, because it could then appear twice. */
  post(c: ChannelId, message: OutgoingMessage): Answer<MessageId>;
  edit(c: ChannelId, id: MessageId, message: OutgoingMessage): Answer<void>;
  /** The bot's own reaction. `emoji` is one character, or `<:name:id>`. One it already has changes nothing. */
  react(c: ChannelId, id: MessageId, emoji: string): Answer<void>;
  /** Another's needs Manage Messages. */
  removeReaction(c: ChannelId, id: MessageId, emoji: string, user: UserId): Answer<void>;
  /** Everyone's reactions with one emoji. Needs Manage Messages. */
  removeEmoji(c: ChannelId, id: MessageId, emoji: string): Answer<void>;
}

/** A command or a button press. Discord is told within its 3 seconds that the bot is working on it. */
export interface InteractionView {
  id: Snowflake; guildId: GuildId; channelId: ChannelId; userId: UserId;
  /** `options` holds only those that were given. A person or a channel is given as its ID. */
  what: { kind: 'command'; name: string; options: ReadonlyMap<string, string | number | boolean> } | { kind: 'choice'; id: string; /** The message it was made on. */ messageId: MessageId; /** What was picked in a list; empty for a button. */ values: string[] };
  /** Sets the reply, which is private unless the command is public; for a choice, the message it was made on. Fails once Discord stops allowing edits. */
  update(message: OutgoingMessage): Answer<void>;
  /** Sends one more private message and leaves the first as it is. */
  tell(message: OutgoingMessage): Answer<void>;
}

/** Discord refuses a number below `minimum` and a text that is not one of the `choices`. */
export interface CommandOption { name: string; description: string; kind: 'switch' | 'number' | 'person' | 'text' | 'channel'; /** Offers the channels that slow mode can be set on. */ slowable?: boolean; minimum?: number; choices?: { name: string; value: string }[] }
/** Without `neededPermissions`, Discord shows the command to everyone. */
export interface CommandDefinition {
  name: string; description: string; neededPermissions: bigint | null; options?: CommandOption[];
  /** Its reply is one that everyone in the channel sees; the others are private. */
  public?: true;
  /** A command with these is given as "name sub", as in "schedule add", and takes the options of the one chosen. */
  subcommands?: { name: string; description: string; options?: CommandOption[] }[];
}

export interface DiscordEvents {
  /** Discord will not let the bot in, and trying again would not help. Comes once; the bot makes no further attempt. */
  refused: DiscordError;
  ready: { guildIds: GuildId[] };
  guildJoined: { guildId: GuildId };
  /** The bot is no longer in the server. Never comes for an outage. */
  guildRemoved: { guildId: GuildId };
  /** Never the bot itself, as for the two below. */
  memberJoined: { guildId: GuildId; member: MemberView };
  /** Left, was kicked or was banned. Discord no longer says the nickname they had here. */
  memberLeft: { guildId: GuildId; userId: UserId; displayName: string; isBot: boolean };
  /** Agreed to the server's rules. Comes only for someone whose joining the bot saw since it started. */
  memberPassedScreening: { guildId: GuildId; member: MemberView };
  /** Someone wrote a message, or so did a bot or a webhook; never the bot itself, and not what Discord writes on its own. */
  messagePosted: { guildId: GuildId; channelId: ChannelId; /** Of a thread, the channel it is in. */ parentId: ChannelId | null; authorId: UserId; isBot: boolean; at: Millis };
  /** One message or many, which may be any messages: nothing but their IDs is told. */
  messageDeleted: { guildId: GuildId; channelId: ChannelId; messageIds: MessageId[] };
  /** Never the bot's own, nor another bot's putting one on. `emoji` is one character, or `<:name:id>`. */
  reactionChanged: { guildId: GuildId; channelId: ChannelId; messageId: MessageId; userId: UserId; emoji: string; added: boolean };
  /** Someone who is not a bot joined, left or changed voice channel. After connecting, each who is in one is told again. */
  voicePresence: VoicePresence;
  interaction: InteractionView;
}
type Handlers = { [K in keyof DiscordEvents]: ((event: DiscordEvents[K]) => Promise<void>)[] };

export type ConnectionStatus = 'connecting' | 'ready' | 'reconnecting' | 'refused';
/** All since startup, except `waiting`. */
export interface DiscordHealth { reconnects: number; freshStarts: number; rateLimitWaits: number; refusals: number; waiting: Record<Lane, number> }

export interface DiscordClient {
  connect(): Answer<void>;
  /** At once, nothing waits for its turn any more and nothing is sent again. */
  disconnect(): Promise<void>;
  status(): ConnectionStatus;
  health(): DiscordHealth;
  /** Discord's clock, as shown by the latest interaction, or before the first one by Discord's first answer. */
  serverTime(): Millis;
  guild(id: GuildId): GuildView | null;
  /** Asks Discord, not memory. `lane` is `interactive` when nothing else is given. */
  fetchMember(guild: GuildId, user: UserId, lane?: Lane): Answer<MemberView>;
  /** Asks Discord, not memory. `lane` is `interactive` when nothing else is given. */
  freshChannel(guild: GuildId, channel: ChannelId, lane?: Lane): Answer<FreshChannel>;
  leave(guild: GuildId): Answer<void>;
  /** The ID of the bot's application; null before Discord has told it. */
  applicationId(): Snowflake | null;
  /** Trades the code of a finished sign-in for who signed in and the servers they are in. The token Discord gives for it is kept nowhere. */
  signIn(grant: { code: string; redirectUri: string; clientSecret: string }): Answer<{ userId: UserId; guildIds: GuildId[] }>;
  registerCommands(commands: CommandDefinition[]): Answer<void>;
  /** The handler is entered before anything else happens, so `serverTime()` read at its start is the moment of the event. */
  on<K extends keyof DiscordEvents>(event: K, handler: (e: DiscordEvents[K]) => Promise<void>): void;
  requests(guild: GuildId, lane: Lane, purpose: Purpose): DiscordRequests;
}

/**
 * Signing in has a line of its own, as a server does: however many try, it takes turns with the servers instead of going ahead of them, and
 * what Discord refuses there pauses signing in long before it could shut the bot out.
 */
const signingIn = { guild: 'sign-in' as GuildId, lane: 'interactive' } as const;
const isFromBot = (m: APIMessage): boolean => m.author.bot === true || m.webhook_id !== undefined;

const optionTypes = {
  switch: ApplicationCommandOptionType.Boolean, number: ApplicationCommandOptionType.Integer,
  person: ApplicationCommandOptionType.User, text: ApplicationCommandOptionType.String,
  channel: ApplicationCommandOptionType.Channel,
} as const;
/** The channels Discord offers for an option of the kind `channel`: those that can be cleared. */
const offered = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice, ChannelType.GuildForum, ChannelType.GuildCategory];
const slowable = [ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildStageVoice, ChannelType.GuildForum, ChannelType.GuildMedia];
const optionBody = (o: CommandOption) => ({
  type: optionTypes[o.kind], name: o.name, description: o.description,
  ...(o.minimum === undefined ? {} : { min_value: o.minimum }), ...(o.choices ? { choices: o.choices } : {}),
  ...(o.kind === 'channel' ? { channel_types: o.slowable ? slowable : offered } : {}),
});
const undeletable = new Set<MessageType>([
  MessageType.RecipientAdd, MessageType.RecipientRemove, MessageType.Call, MessageType.ChannelNameChange, MessageType.ChannelIconChange,
  MessageType.ThreadStarterMessage,
]);

/** The kinds of message a person writes; the others are Discord's notes of joining, pinning and so on. */
const written = new Set<MessageType>([MessageType.Default, MessageType.Reply]);

/** The reasons for closing a connection after which Discord wants no new attempt. */
function refusalFor(closeCode: number): DiscordError | null {
  if (closeCode === GatewayCloseCodes.AuthenticationFailed) return { module: 'discord', code: 'badToken' };
  if (closeCode === GatewayCloseCodes.DisallowedIntents) return { module: 'discord', code: 'accessNotEnabled', which: 'serverMembers' };
  return closeCode >= GatewayCloseCodes.InvalidShard && closeCode <= GatewayCloseCodes.InvalidIntents ? { module: 'discord', code: 'rejected', discordCode: closeCode } : null;
}

function threadView(c: APIThreadChannel): ThreadView {
  const id = c.id as ChannelId;
  const created = c.thread_metadata?.create_timestamp;
  return {
    id, parentId: c.parent_id as ChannelId, ownerId: c.owner_id as UserId, createdAt: (created ? Date.parse(created) : timeOf(id)) as Millis,
    archived: c.thread_metadata?.archived ?? false, locked: c.thread_metadata?.locked ?? false,
    pinned: ((c.flags ?? 0) & ChannelFlags.Pinned) !== 0, newestMessageId: (c.last_message_id ?? null) as MessageId | null,
  };
}

/** Where the bot may not attach files, a text that says so is better than nothing. */
async function withoutFileIfRefused(message: OutgoingMessage, show: (message: OutgoingMessage) => Promise<Result<void, DiscordError>>): Promise<Result<void, DiscordError>> {
  const shown = await show(message);
  if (shown.ok || !message.file || (shown.error.code !== 'forbidden' && shown.error.code !== 'rejected')) return shown;
  return show(withoutFile(message));
}

const repeatWindow = 10 * 60_000;

/** Discord can deliver an event twice, for one when a dropped connection resumes. Answers true for the first time only. */
function createRepeatFilter(): (event: GatewayDispatchPayload, shard: number) => boolean {
  /**
   * Interactions and messages; joins, which are told apart by the moment of joining, so that joining again is a new one;
   * and leaves, which carry no moment, so that they are remembered until the same person joins.
   */
  const seen = new Map<string, number>();
  const last = new Map<number, number>();
  return (event, shard) => {
    // Numbers only grow within one session, and READY starts a new one.
    if (event.t !== GatewayDispatchEvents.Ready && event.s <= (last.get(shard) ?? 0)) return false;
    last.set(shard, event.s);
    const id = event.t === GatewayDispatchEvents.InteractionCreate || event.t === GatewayDispatchEvents.MessageCreate ? event.d.id
      : event.t === GatewayDispatchEvents.GuildMemberAdd ? `${event.d.guild_id} ${event.d.user.id} ${event.d.joined_at}`
      : event.t === GatewayDispatchEvents.GuildMemberRemove ? `left ${event.d.guild_id} ${event.d.user.id}` : null;
    if (id === null) return true;
    const now = performance.now();
    for (const [known, at] of seen) {
      if (now - at < repeatWindow) break;
      seen.delete(known);
    }
    if (seen.has(id)) return false;
    seen.set(id, now);
    if (event.t === GatewayDispatchEvents.GuildMemberAdd) seen.delete(`left ${event.d.guild_id} ${event.d.user.id}`);
    return true;
  };
}

/** How an address names an emoji. A symbol typed without the mark that makes it emoji is unknown to Discord. */
function reactionPath(emoji: string): string {
  const own = /^<a?:([^:]*):(\d+)>$/.exec(emoji);
  if (own) return encodeURIComponent(`${own[1]}:${own[2]}`);
  return encodeURIComponent(/^\p{RGI_Emoji}$/v.test(emoji) ? emoji : `${emoji}\uFE0F`);
}

const nothing = (result: Result<unknown, DiscordError>): Result<void, DiscordError> => (result.ok ? ok(undefined) : result);

export function createDiscord({ token, api, log, limits }: { token: string; api?: string; log: Log; limits?: Partial<Limits> }): DiscordClient {
  let clock = { discord: Date.now(), local: performance.now(), known: false };
  const serverTime = (): Millis => Math.trunc(clock.discord + (performance.now() - clock.local)) as Millis;
  const { rest, send, stop, health: requestHealth } = createRest({ token, api, log, limits, serverTime,
    onBadToken: () => refuse({ module: 'discord', code: 'badToken' }),
    // This computer's clock may be wrong, and data is deleted by date.
    onTime(time) {
      if (!clock.known) clock = { discord: time, local: performance.now(), known: true };
    },
  });
  const sessions = new Map<number, SessionInfo | null>();
  let stopping = false;
  const gateway = new WebSocketManager({
    token, intents: GatewayIntentBits.Guilds | GatewayIntentBits.GuildMembers | GatewayIntentBits.GuildMessages | GatewayIntentBits.GuildMessageReactions | GatewayIntentBits.GuildVoiceStates, rest,
    // The library waits a moment before it replaces a dropped connection, and `destroy` does nothing during that wait.
    // It asks for the session right before connecting, so not answering is what keeps a stopped bot from connecting again.
    retrieveSessionInfo: (shard) => (stopping ? new Promise<never>(() => {}) : (sessions.get(shard) ?? null)),
    updateSessionInfo: (shard, session) => void sessions.set(shard, session),
  });
  const picture = new Picture();
  const firstTime = createRepeatFilter();
  let answeredPublicly: ReadonlySet<string> = new Set();
  const handlers: Handlers = { refused: [], ready: [], guildJoined: [], guildRemoved: [], memberJoined: [], memberLeft: [], memberPassedScreening: [], messagePosted: [], messageDeleted: [], reactionChanged: [], voicePresence: [], interaction: [] };
  /** Who joined and has not yet agreed to the rules, as "server user". */
  const screening = new Set<string>();
  let self = '';
  const refusal = Promise.withResolvers<Result<never, DiscordError>>();
  let status: ConnectionStatus = 'connecting';
  let applicationId = '0' as Snowflake;
  /** The servers the bot is in, those with an outage included. */
  let guilds = new Set<string>();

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
    clock = { discord: timeOf(id), local: performance.now(), known: true };
    if (data.guild_id === undefined || data.member === undefined || data.channel === undefined) return null;
    let what: InteractionView['what'];
    if (data.type === InteractionType.ApplicationCommand && data.data.type === ApplicationCommandType.ChatInput) {
      const top = data.data.options ?? [];
      const sub = top.find((o) => o.type === ApplicationCommandOptionType.Subcommand);
      const given = (sub ? (sub.options ?? []) : top).flatMap((o) => ('value' in o ? [[o.name, o.value] as const] : []));
      what = { kind: 'command', name: sub ? `${data.data.name} ${sub.name}` : data.data.name, options: new Map(given) };
    }
    else if (data.type === InteractionType.MessageComponent) {
      what = { kind: 'choice', id: data.data.custom_id, messageId: data.message.id as MessageId, values: 'values' in data.data ? data.data.values.map(String) : [] };
    }
    else return null;

    const guildId = data.guild_id as GuildId;
    const origin = { guild: guildId, lane: 'interactive', answer: true } as const;
    const acknowledged = send('post', Routes.interactionCallback(data.id, data.token), {
      auth: false, origin,
      body: what.kind === 'command'
        ? { type: InteractionResponseType.DeferredChannelMessageWithSource, data: answeredPublicly.has(what.name) ? {} : { flags: MessageFlags.Ephemeral } }
        : { type: InteractionResponseType.DeferredMessageUpdate },
    });
    // Whoever replies sees a failure; until then it must not count as unhandled, which would stop the program.
    acknowledged.catch(() => undefined);
    return {
      id, guildId, channelId: data.channel.id as ChannelId, userId: data.member.user.id as UserId, what,
      async update(message) {
        const first = await acknowledged;
        if (!first.ok) return first;
        return withoutFileIfRefused(message, async (m) => nothing(await send('patch', Routes.webhookMessage(applicationId, data.token, '@original'), { auth: false, origin, ...requestFor(m, true), repeatable: true })));
      },
      async tell(message) {
        const first = await acknowledged;
        if (!first.ok) return first;
        return withoutFileIfRefused(message, async (m) => {
          const { body, ...rest } = requestFor(m, false);
          return nothing(await send('post', Routes.webhook(applicationId, data.token), { auth: false, origin, ...rest, body: { ...body, flags: MessageFlags.Ephemeral } }));
        });
      },
    };
  }

  function dispatch(event: GatewayDispatchPayload, shard: number): void {
    if (!firstTime(event, shard)) return;
    for (const moved of picture.apply(event)) emit('voicePresence', moved);
    if (event.t === GatewayDispatchEvents.Ready) {
      applicationId = event.d.application.id as Snowflake;
      self = event.d.user.id;
      guilds = new Set(event.d.guilds.map((g) => g.id));
      emit('ready', { guildIds: [...guilds] as GuildId[] });
    } else if (event.t === GatewayDispatchEvents.GuildCreate && !event.d.unavailable) {
      // The end of an outage looks the same as being added.
      if (guilds.has(event.d.id)) return;
      guilds.add(event.d.id);
      emit('guildJoined', { guildId: event.d.id as GuildId });
    } else if (event.t === GatewayDispatchEvents.GuildDelete && !event.d.unavailable) {
      guilds.delete(event.d.id);
      emit('guildRemoved', { guildId: event.d.id as GuildId });
    } else if (event.t === GatewayDispatchEvents.GuildMemberAdd && event.d.user.id !== self) {
      const { guild_id: guildId, user } = event.d;
      if (event.d.pending) screening.add(`${guildId} ${user.id}`);
      emit('memberJoined', { guildId: guildId as GuildId, member: memberView(user.id as UserId, event.d) });
    } else if (event.t === GatewayDispatchEvents.GuildMemberRemove && event.d.user.id !== self) {
      const { guild_id: guildId, user } = event.d;
      screening.delete(`${guildId} ${user.id}`);
      emit('memberLeft', { guildId: guildId as GuildId, userId: user.id as UserId, displayName: userName(user), isBot: user.bot === true });
    } else if (event.t === GatewayDispatchEvents.GuildMemberUpdate && event.d.pending === false) {
      const { guild_id: guildId, user } = event.d;
      if (!screening.delete(`${guildId} ${user.id}`)) return;
      emit('memberPassedScreening', { guildId: guildId as GuildId, member: memberView(user.id as UserId, event.d as APIGuildMember) });
    } else if (event.t === GatewayDispatchEvents.MessageCreate && event.d.guild_id !== undefined && written.has(event.d.type) && event.d.author.id !== self) {
      const guildId = event.d.guild_id as GuildId;
      const channelId = event.d.channel_id as ChannelId;
      emit('messagePosted', {
        guildId, channelId, parentId: picture.threadParent(guildId, channelId), authorId: event.d.author.id as UserId, isBot: isFromBot(event.d), at: timeOf(event.d.id as MessageId) as Millis,
      });
    } else if ((event.t === GatewayDispatchEvents.MessageDelete || event.t === GatewayDispatchEvents.MessageDeleteBulk) && event.d.guild_id !== undefined) {
      const ids = 'ids' in event.d ? event.d.ids : [event.d.id];
      emit('messageDeleted', { guildId: event.d.guild_id as GuildId, channelId: event.d.channel_id as ChannelId, messageIds: ids as MessageId[] });
    } else if ((event.t === GatewayDispatchEvents.MessageReactionAdd || event.t === GatewayDispatchEvents.MessageReactionRemove) && event.d.guild_id !== undefined) {
      const added = event.t === GatewayDispatchEvents.MessageReactionAdd;
      if (event.d.user_id === self || ('member' in event.d && event.d.member?.user?.bot === true)) return;
      const { id, name, animated } = event.d.emoji;
      // A server's own emoji that was deleted comes without its name.
      const emoji = id === null ? name : `<${animated ? 'a' : ''}:${name ?? '_'}:${id}>`;
      if (emoji === null) return;
      emit('reactionChanged', { guildId: event.d.guild_id as GuildId, channelId: event.d.channel_id as ChannelId, messageId: event.d.message_id as MessageId, userId: event.d.user_id as UserId, emoji, added });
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
  let everConnected = false;
  let reconnects = 0;
  let freshStarts = 0;
  /** `fresh`: a new session was started, which Discord limits per day; otherwise the old one went on. */
  const connected = (event: string, fresh: boolean) => (): void => {
    log('info', event);
    if (everConnected) reconnects += 1;
    everConnected = true;
    if (fresh) freshStarts += 1;
    if (status !== 'refused') status = 'ready';
  };
  gateway.on(WebSocketShardEvents.Ready, connected('discord.ready', true));
  gateway.on(WebSocketShardEvents.Resumed, connected('discord.resumed', false));
  gateway.on(WebSocketShardEvents.Error, (problem) => {
    // After a refusal the library repeats in its own words what `refused` already said.
    if (status !== 'refused') log('error', 'discord.connectionError', { problem: problem.message });
  });

  async function look(ask: Send, id: ChannelId) {
    const found = await ask<APIChannel>('get', Routes.channel(id));
    return found.ok ? ok(snapshotOf(found.value)) : found;
  }

  function requests(guild: GuildId, lane: Lane, purpose: Purpose): DiscordRequests {
    const ask: Send = (method, route, options) => send(method, route, { ...options, origin: { guild, lane, purpose } });
    return {
      async setTimeout(user, until, reason) {
        return nothing(await ask('patch', Routes.guildMember(guild, user), { body: { communication_disabled_until: new Date(until).toISOString() }, reason }));
      },
      async clearTimeout(user, reason) {
        return nothing(await ask('patch', Routes.guildMember(guild, user), { body: { communication_disabled_until: null }, reason }));
      },
      async setSlowMode(c, seconds, reason) {
        return nothing(await ask('patch', Routes.channel(c), { body: { rate_limit_per_user: seconds }, reason }));
      },
      async react(c, id, emoji) {
        return nothing(await ask('put', Routes.channelMessageOwnReaction(c, id, reactionPath(emoji)), { repeatable: true }));
      },
      async removeReaction(c, id, emoji, user) {
        const route = user === self || user === (applicationId as string) ? Routes.channelMessageOwnReaction(c, id, reactionPath(emoji)) : Routes.channelMessageUserReaction(c, id, reactionPath(emoji), user);
        return nothing(await ask('delete', route));
      },
      async removeEmoji(c, id, emoji) {
        return nothing(await ask('delete', Routes.channelMessageReaction(c, id, reactionPath(emoji))));
      },
      async addRole(user, role, reason) {
        return nothing(await ask('put', Routes.guildMemberRole(guild, user, role), { reason }));
      },
      async removeRole(user, role, reason) {
        return nothing(await ask('delete', Routes.guildMemberRole(guild, user, role), { reason }));
      },
      async kick(user, reason) {
        return nothing(await ask('delete', Routes.guildMember(guild, user), { reason, repeatable: false }));
      },
      async ban(user, reason) {
        return nothing(await ask('put', Routes.guildBan(guild, user), { body: {}, reason }));
      },
      async unban(user, reason) {
        return nothing(await ask('delete', Routes.guildBan(guild, user), { reason, repeatable: false }));
      },
      async getBan(user) {
        const found = await ask<{ reason?: string | null }>('get', Routes.guildBan(guild, user));
        if (found.ok) return ok({ reason: found.value.reason ?? null });
        return found.error.code === 'notFound' && found.error.discordCode === RESTJSONErrorCodes.UnknownBan ? ok(null) : found;
      },
      async listMessages(c, before, limit) {
        const found = await ask<APIMessage[]>('get', Routes.channelMessages(c), { query: new URLSearchParams({ before, limit: String(limit) }) });
        return found.ok ? ok(found.value.map((m): MessageView => ({
          id: m.id as MessageId, pinned: m.pinned, deletable: !undeletable.has(m.type), starter: m.type === MessageType.ThreadStarterMessage,
          authorId: m.author.id as UserId, fromBot: isFromBot(m),
        }))) : found;
      },
      async bulkDelete(c, ids, reason, halt) {
        return nothing(await ask('post', Routes.channelBulkDelete(c), { body: { messages: ids }, reason, repeatable: true, halt }));
      },
      async deleteMessage(c, id, reason, halt) {
        return nothing(await ask('delete', Routes.channelMessage(c, id), { reason, halt }));
      },
      async listThreads(parent, set, before) {
        if (set === 'active') {
          const found = await ask<RESTGetAPIGuildThreadsResult>('get', Routes.guildActiveThreads(guild));
          return found.ok ? ok({ items: (found.value.threads as APIThreadChannel[]).filter((c) => c.parent_id === parent).map(threadView), next: null }) : found;
        }
        const query = new URLSearchParams({ limit: '100', ...(before === null ? {} : { before }) });
        const found = await ask<RESTGetAPIChannelThreadsArchivedPublicResult>('get', Routes.channelThreads(parent, set === 'archivedPublic' ? 'public' : 'private'), { query });
        if (!found.ok) return found;
        const threads = found.value.threads as APIThreadChannel[];
        return ok({ items: threads.map(threadView), next: found.value.has_more ? (threads.at(-1)?.thread_metadata?.archive_timestamp ?? null) : null });
      },
      async getThread(id) {
        const found = await ask<APIThreadChannel>('get', Routes.channel(id));
        return found.ok ? ok(threadView(found.value)) : found;
      },
      async threadStarter(id) {
        // The first message of a post has the ID of the post.
        const found = await ask<APIMessage>('get', Routes.channelMessage(id, id));
        if (found.ok) return ok({ authorId: found.value.author.id as UserId, fromBot: isFromBot(found.value) });
        return found.error.code === 'notFound' && found.error.discordCode === RESTJSONErrorCodes.UnknownMessage ? ok(null) : found;
      },
      async setThreadArchived(id, archived, reason) {
        return nothing(await ask('patch', Routes.channel(id), { body: { archived }, reason, repeatable: true }));
      },
      async hasPins(c) {
        const found = await ask<RESTGetAPIChannelMessagesPinsResult>('get', Routes.channelMessagesPins(c), { query: new URLSearchParams({ limit: '1' }) });
        return found.ok ? ok(found.value.items.length > 0) : found;
      },
      async deleteChannel(id, reason, stillWanted) {
        // The deletion holds its turn meanwhile, so the reads go in the lane that clears cannot fill.
        const urgent: Send = (method, route, options) => send(method, route, { ...options, origin: { guild, lane: 'interactive', purpose } });
        return nothing(await ask('delete', Routes.channel(id), { reason, once: true, stillWanted: stillWanted && (() => stillWanted((other) => look(urgent, other))) }));
      },
      async snapshotChannel(id) {
        return look(ask, id);
      },
      async createChannel(like, name, reason, halt) {
        const made = await ask<APIChannel>('post', Routes.guildChannels(guild), { body: bodyOf(like, name), reason, halt });
        return made.ok ? ok(made.value.id as ChannelId) : made;
      },
      async renameAndPlace(id, name, position, reason) {
        return nothing(await ask('patch', Routes.channel(id), { body: { name, position }, reason, repeatable: true }));
      },
      async findChannelsByTag(tag, createdAfter) {
        const found = await ask<APIChannel[]>('get', Routes.guildChannels(guild));
        return found.ok ? ok(found.value.filter((c) => plain(c.name ?? '').includes(plain(tag)) && timeOf(c.id as Snowflake) >= createdAfter).map((c) => c.id as ChannelId)) : found;
      },
      async onboardingChannels() {
        const found = await ask<RESTGetAPIGuildOnboardingResult>('get', Routes.guildOnboarding(guild));
        if (!found.ok) return found;
        const { enabled, default_channel_ids: shown, prompts } = found.value;
        return ok(enabled ? ([...new Set([...shown, ...prompts.flatMap((p) => p.options.flatMap((o) => o.channel_ids))])] as ChannelId[]) : []);
      },
      async post(c, message) {
        const posted = await ask<APIMessage>('post', Routes.channelMessages(c), requestFor(message, false));
        return posted.ok ? ok(posted.value.id as MessageId) : posted;
      },
      async edit(c, id, message) {
        return nothing(await ask('patch', Routes.channelMessage(c, id), { ...requestFor(message, true), repeatable: true }));
      },
    };
  }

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
    health: () => ({ reconnects, freshStarts, ...requestHealth() }),
    serverTime,
    guild: (id) => picture.guild(id),
    applicationId: () => (applicationId === '0' ? null : applicationId),
    async signIn({ code, redirectUri, clientSecret }) {
      const form = new URLSearchParams({ client_id: applicationId, client_secret: clientSecret, grant_type: 'authorization_code', code, redirect_uri: redirectUri });
      // A code works once, so it is sent once.
      const traded = await send<RESTPostOAuth2AccessTokenResult>('post', Routes.oauth2TokenExchange(), {
        auth: false, origin: signingIn, once: true, body: form.toString(), passThroughBody: true, headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
      if (!traded.ok) return traded;
      const theirs = { auth: false, origin: signingIn, headers: { authorization: `Bearer ${traded.value.access_token}` } };
      const [user, servers] = await Promise.all([send<APIUser>('get', Routes.user(), theirs), send<RESTGetAPICurrentUserGuildsResult>('get', Routes.userGuilds(), theirs)]);
      if (!user.ok) return user;
      if (!servers.ok) return servers;
      return ok({ userId: user.value.id as UserId, guildIds: servers.value.map((g) => g.id as GuildId) });
    },
    async fetchMember(guild, user, lane = 'interactive') {
      const found = await send<APIGuildMember>('get', Routes.guildMember(guild, user), { origin: { guild, lane } });
      return found.ok ? ok(memberView(user, found.value)) : found;
    },
    async freshChannel(guild, id, lane = 'interactive') {
      const self = picture.guild(guild)?.self.userId;
      if (self === undefined) return fail({ module: 'discord', code: 'unavailable', mayHaveHappened: false });
      const sending = { origin: { guild, lane } };
      const [channel, roles, member] = await Promise.all([
        send<APIChannel>('get', Routes.channel(id), sending), send<APIRole[]>('get', Routes.guildRoles(guild), sending),
        send<APIGuildMember>('get', Routes.guildMember(guild, self), sending),
      ]);
      if (!channel.ok) return channel;
      if (!roles.ok) return roles;
      if (!member.ok) return member;
      return ok({ channel: channelView(channel.value), roles: rolesView(roles.value), self: memberView(self, member.value) });
    },
    async leave(guild) {
      return nothing(await send('delete', Routes.userGuild(guild), { origin: { guild, lane: 'interactive' } }));
    },
    async registerCommands(commands) {
      answeredPublicly = new Set(commands.filter((c) => c.public).map((c) => c.name));
      return nothing(await send('put', Routes.applicationCommands(applicationId), {
        repeatable: true,
        body: commands.map((c) => ({
          type: ApplicationCommandType.ChatInput, name: c.name, description: c.description,
          default_member_permissions: c.neededPermissions?.toString() ?? null,
          options: c.subcommands
            ? c.subcommands.map((sub) => ({ type: ApplicationCommandOptionType.Subcommand, name: sub.name, description: sub.description, options: (sub.options ?? []).map(optionBody) }))
            : (c.options ?? []).map(optionBody),
          contexts: [InteractionContextType.Guild], integration_types: [ApplicationIntegrationType.GuildInstall],
        })),
      }));
    },
    on(event, handler) {
      handlers[event].push(handler);
    },
    requests,
  };
}
