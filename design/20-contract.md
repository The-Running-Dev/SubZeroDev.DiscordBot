# Contract — SubZeroDev.DiscordBot

Written from `10-design.md`. TypeScript declarations, signatures only.

## Invariants

### Clearing

1. An in-place clear never deletes a message, thread or post whose ID is above the clear's cutoff, nor a thread or post
   holding such a message when last asked, right before deletion. — clearing
2. A filtered clear deletes only items that match every filter it was given. — clearing
3. A "last N" target deletes nothing until its floor is saved, and nothing below that floor, however often it
   restarts. — clearing
4. Only a wipe deletes threads in a text, announcement or voice channel. — clearing
5. With "keep pinned", no pinned message or pinned post is deleted, and no thread or post holding a pin. — clearing
6. A recreate has no filter and does not keep pins. — clearing
7. A clear started by a schedule is always in place. — schedules
8. Every clear started by a person records whether it was confirmed or the confirmation was skipped. A skip
   happens only when that person asked for it on that request. — clearing
9. A confirmed clear covers exactly the channels its preview listed as clearable, or fewer. — clearing
10. A preview is used at most once, only by the person who made it, and within 15 minutes. — clearing
11. At most one unfinished target exists per channel. — store
12. The old channel is deleted only after its replacement exists and the replacement's ID is saved. — clearing
13. After a recreate is recorded, no setting, schedule or self-role message refers to the old channel. Self-role
    messages that were in it are marked missing. — clearing, through the handlers `app` supplies
14. A cancelled target sends no further delete requests, except to finish a recreate whose old channel is
    already being deleted. — clearing
15. A clear is reported clean only if every target finished and nothing was undeletable. — clearing
16. A target of a clear started by a person starts only within one hour of confirmation, and only if clearing is on and
   that person and the bot may clear the channel at that moment. A recreate repeats this check right before
   deleting the old channel. — clearing
17. An empty page counts as the end of a channel only if a fresh check then shows the bot can read there. — clearing
18. Once the old channel is gone, the replacement is recorded before anything else is tried, whatever happens next. — clearing
19. Nothing the bot posts where others can read it names a channel, except by channel mention, or says who asked for a
   clear, except in the log channel. — clearing, journal
20. While a clear is unfinished, its filter never gets wider. — clearing

### Schedules

21. However many runs were missed, a schedule creates one clear on return. — schedules
22. Creating a schedule's clear and moving its due time happen together or not at all. — schedules
23. A schedule has a due time exactly when none of its three holds is set. Lifting the last one computes the next due
    time from now, never from the past. — store, schedules
24. A hold is lifted only by its own cause: `featureOff` by turning clearing on, the other two by an admin's
   resume. — schedules
25. A due time is never moved while the server's channels are unknown. — schedules

### Permission

26. No operation with an `Actor` changes or returns server data unless `access` allowed it during that call. — every
    feature module. A schedule on a category later clears channels that did not exist when it was allowed.
27. Changes and actions use member data fetched from Discord during the call. Only reads may use the in-memory
    picture. — access
28. Nobody can act on the server owner, the bot, themselves, or a member ranked equal to or above them. The owner
    outranks everyone. The one exception is correcting one's own XP. — access
29. A role can be put into automatic roles, self roles or level rewards only if it ranks below both the actor and
    the bot, and is not managed by an integration. — access
30. The operator's configuration never grants anyone rights in a server. — access

### Moderation

31. Every action on a member is saved before it is sent to Discord. — moderation
32. A temporary ban's unban is saved before the ban is sent. — moderation
33. A member has at most one pending unban, and it always refers to a ban the bot placed or is placing. — store, moderation
34. The bot never lifts a ban whose reason lacks the reference it saved. — moderation
35. No failed request removes the end date of a ban already in place. — moderation
36. Saving a warning, counting, and saving the resulting punishment share one transaction. — moderation
37. A punishment caused by a warning is sent only if the person who gave the warning could give it directly. Otherwise it
   is saved as `due`, and only someone who could give it can apply it. — moderation
38. A member has at most one due punishment. — store
39. Moderation records are never edited except for state, voiding and blanked IDs, and never deleted except by member
    deletion or server deletion. — moderation

### Levels

40. XP never falls, except by deletion or an admin's correction, and is never below zero. — levels
41. A member earns message XP at most once per cooldown. Bots and webhooks earn none. — levels
42. Level is always computed from total XP. — levels

### Data

43. No message text, member name, Discord sign-in token or bot token is written to the database or the
    logs. — store, discord, identity
44. A server's data is deleted once it has been removed for 30 days, and not earlier. An outage never counts as removal. — servers
45. Deleting a server row deletes everything belonging to that server. — store
46. After a member's deletion, their ID remains only in a pending unban and in clears that have not ended. Those lose it
   when they end. — servers, through each owning module
47. Clears that ended, log entries and pre-upgrade copies are deleted after 90, 90 and 30 days. — clearing, journal, store
48. Discord IDs are never converted to ordinary numbers. — core
49. One database is open in at most one running copy. — store

### Discord

50. Clears use at most 30 requests a second in total. Every lane is shared between servers in turn. — discord
51. No server causes more than 50 refused requests in 10 minutes, not counting those already sent. — discord
52. Nothing the bot posts can notify everyone, here or a role. A welcome may notify only the member it
    welcomes. — discord
53. A refused token or a missing privileged access is never retried automatically. — discord
54. A target stops at its first "forbidden" reply. After a recreate's old channel is gone, that ends only the renaming. — clearing
55. No message is sent with more than 2,000 characters. Whatever is cut is complete in an attached file. — discord

### Added 2026-12-26

56. An event that Discord delivers twice within 10 minutes reaches the feature modules once. — discord
57. A preview's count never changes what a clear deletes. — clearing
58. A preview, or any other ID, made in one server is `notFound` in every other server. — every feature module
59. An XP correction that would hand out a reward the actor could not grant changes nothing. — levels
60. An XP correction and its log entry are saved together or not at all. — levels
61. Health figures and `/healthz` name no server, channel or person. — app
62. The report of missing permissions never names a channel its reader cannot see. — servers

## Public surface

### core

```ts
type Snowflake = string & { readonly brand: 'Snowflake' };
type GuildId = Snowflake; type ChannelId = Snowflake; type UserId = Snowflake;
type RoleId = Snowflake; type MessageId = Snowflake;
type EntityId = string & { readonly brand: 'EntityId' };
type Millis = number & { readonly brand: 'Millis' }; // UTC

type Result<T, E extends AppError> = { ok: true; value: T } | { ok: false; error: E };

interface Actor { readonly guildId: GuildId; readonly userId: UserId; readonly via: 'command' | 'dashboard' }
interface Page<T> { items: T[]; next: string | null }
interface PageRequest { after?: string; limit?: number } // 1–100, default 50

function parseSnowflake(text: string): Snowflake | null;
function compareSnowflakes(a: Snowflake, b: Snowflake): -1 | 0 | 1;
function snowflakeAt(time: Millis): Snowflake;
function timeOf(id: Snowflake): Millis;
```

### store

```ts
interface Store {
  transaction<T>(work: (tx: Tx) => T): T; // synchronous: work must not wait on anything
  backup(path: string): Promise<Result<void, StoreError>>;
  writable(): boolean;
  removeOldCopies(now: Millis): void; // keeps the newest pre-upgrade copy, for 30 days
  close(): void;
}
function openStore(dataDirectory: string): Result<Store, StoreError>;
```

`Tx` offers typed queries over the schema below. A caller may rely on all-or-nothing. It must never call Discord
inside a transaction.

### discord

```ts
type Lane = 'interactive' | 'events' | 'background'; // commands and dashboard; automatic work; clears
type Purpose = 'clearing' | 'moderation' | 'welcome' | 'goodbye' | 'autoRoles' | 'selfRoles' | 'levels' | 'log';

interface DiscordClient {
  connect(): Promise<Result<void, DiscordError>>;
  disconnect(): Promise<void>;
  status(): 'connecting' | 'ready' | 'reconnecting' | 'refused';
  serverTime(): Millis;
  guild(id: GuildId): GuildView | null; // in-memory picture
  guildIds(): GuildId[];
  fetchMember(guild: GuildId, user: UserId): Promise<Result<MemberView, DiscordError>>;
  on<K extends keyof DiscordEvents>(event: K, handler: (e: DiscordEvents[K]) => Promise<void>): void;
  requests(guild: GuildId, lane: Lane, purpose: Purpose): DiscordRequests;
  freshChannel(guild: GuildId, channel: ChannelId): Promise<Result<FreshChannel, DiscordError>>; // asks Discord, not memory
  leave(guild: GuildId): Promise<Result<void, DiscordError>>;
  health(): DiscordHealth;
}
interface DiscordHealth { reconnects: number; freshStarts: number; rateLimitWaits: number; refusals: number; waiting: Record<Lane, number> } // since startup, except waiting
interface FreshChannel { channel: ChannelView; roles: ReadonlyMap<RoleId, RoleView>; self: MemberView }

interface DiscordEvents {
  guildJoined: { guildId: GuildId };
  guildRemoved: { guildId: GuildId }; // never emitted for an outage
  ready: { guildIds: GuildId[] };
  memberJoined: { guildId: GuildId; member: MemberView };
  memberLeft: { guildId: GuildId; userId: UserId; displayName: string; isBot: boolean }; // left, kicked or banned; never the bot itself
  memberPassedScreening: { guildId: GuildId; member: MemberView };
  messagePosted: { guildId: GuildId; channelId: ChannelId; parentId: ChannelId | null; authorId: UserId; isBot: boolean; at: Millis };
  messageDeleted: { guildId: GuildId; channelId: ChannelId; messageIds: MessageId[] };
  reactionChanged: { guildId: GuildId; channelId: ChannelId; messageId: MessageId; userId: UserId; emoji: string; added: boolean };
  voicePresence: { guildId: GuildId; userId: UserId; channelId: ChannelId | null };
  banRemoved: { guildId: GuildId; userId: UserId };
  interaction: InteractionView;
}

interface GuildView {
  id: GuildId; name: string; ownerId: UserId; memberCount: number; available: boolean;
  afkChannelId: ChannelId | null; systemChannelId: ChannelId | null; rulesChannelId: ChannelId | null; updatesChannelId: ChannelId | null;
  channels: ReadonlyMap<ChannelId, ChannelView>; roles: ReadonlyMap<RoleId, RoleView>; self: MemberView;
}
type ClearableKind = 'text' | 'announcement' | 'forum' | 'voice';
interface ChannelView { id: ChannelId; name: string; kind: ClearableKind | 'category' | 'other'; parentId: ChannelId | null; position: number; overwrites: OverwriteView[]; slowModeSeconds: number | null } // null: this kind has no slow mode
interface OverwriteView { id: Snowflake; subject: 'role' | 'member'; allow: bigint; deny: bigint }
interface RoleView { id: RoleId; name: string; position: number; permissions: bigint; managed: boolean }
interface MemberView { userId: UserId; displayName: string; isBot: boolean; roleIds: RoleId[]; pendingScreening: boolean; timedOutUntil: Millis | null }
interface MessageView { id: MessageId; authorId: UserId; fromBot: boolean; type: number; pinned: boolean; deletable: boolean }
interface ThreadView { id: ChannelId; parentId: ChannelId; ownerId: UserId; pinned: boolean; archived: boolean; newestMessageId: MessageId | null }
interface ChannelSnapshot { name: string; kind: ClearableKind; parentId: ChannelId | null; position: number; overwrites: OverwriteView[]; properties: Record<string, unknown> }

interface DiscordRequests {
  listMessages(c: ChannelId, before: MessageId, limit: number): Promise<Result<MessageView[], DiscordError>>;
  bulkDelete(c: ChannelId, ids: MessageId[], reason: string): Promise<Result<void, DiscordError>>; // 2–100 unique IDs
  deleteMessage(c: ChannelId, id: MessageId, reason: string): Promise<Result<void, DiscordError>>;
  listThreads(parent: ChannelId, set: 'active' | 'archivedPublic' | 'archivedPrivate', before: string | null): Promise<Result<Page<ThreadView>, DiscordError>>;
  getThread(id: ChannelId): Promise<Result<ThreadView, DiscordError>>;
  threadStarter(id: ChannelId): Promise<Result<{ authorId: UserId; fromBot: boolean } | null, DiscordError>>; // from its first message; null when that is gone
  setThreadArchived(id: ChannelId, archived: boolean, reason: string): Promise<Result<void, DiscordError>>;
  hasPins(c: ChannelId): Promise<Result<boolean, DiscordError>>; // channel or thread
  onboardingChannels(): Promise<Result<ChannelId[], DiscordError>>;
  deleteChannel(id: ChannelId, reason: string): Promise<Result<void, DiscordError>>; // also threads
  snapshotChannel(id: ChannelId): Promise<Result<ChannelSnapshot, DiscordError>>;
  createChannel(s: ChannelSnapshot, name: string, reason: string): Promise<Result<ChannelId, DiscordError>>;
  renameAndPlace(id: ChannelId, name: string, position: number, reason: string): Promise<Result<void, DiscordError>>;
  findChannelsByTag(tag: string, createdAfter: Millis): Promise<Result<ChannelId[], DiscordError>>; // asks Discord; compares letters and digits only, ignoring case
  post(c: ChannelId, m: OutgoingMessage): Promise<Result<MessageId, DiscordError>>;
  edit(c: ChannelId, id: MessageId, m: OutgoingMessage): Promise<Result<void, DiscordError>>;
  react(c: ChannelId, id: MessageId, emoji: string): Promise<Result<void, DiscordError>>;
  removeReaction(c: ChannelId, id: MessageId, emoji: string, user: UserId): Promise<Result<void, DiscordError>>;
  setTimeout(user: UserId, until: Millis, reason: string): Promise<Result<void, DiscordError>>;
  clearTimeout(user: UserId, reason: string): Promise<Result<void, DiscordError>>;
  setSlowMode(c: ChannelId, seconds: number, reason: string): Promise<Result<void, DiscordError>>;
  kick(user: UserId, reason: string): Promise<Result<void, DiscordError>>;
  ban(user: UserId, reason: string): Promise<Result<void, DiscordError>>;
  unban(user: UserId, reason: string): Promise<Result<void, DiscordError>>;
  getBan(user: UserId): Promise<Result<{ reason: string | null } | null, DiscordError>>; // null: not banned
  addRole(user: UserId, role: RoleId, reason: string): Promise<Result<void, DiscordError>>;
  removeRole(user: UserId, role: RoleId, reason: string): Promise<Result<void, DiscordError>>;
}
interface OutgoingMessage { text: string; mention?: UserId; file?: { name: string; text: string }; choices?: { style: 'buttons' | 'menu'; items: { id: string; label: string; emoji?: string }[] } }
function fitMessage(text: string): OutgoingMessage; // over 2,000 characters: shortened, with the full text as a file
```

Requests honour rate limits and retry only reads and deletes. `InteractionView` is listed under *Unresolved*.

`fromBot` is true for bot accounts, apps and webhooks. No view has a field for text, attachments, embeds or polls, because
Discord leaves all of them empty for this bot.

**Events delivered twice.** A message or interaction is recognised by its ID, a join by the member and the join time, and
anything else by the connection's session and sequence number.

**Refusals.** Replies 401, 403 and 429 count, except a 429 that Discord marks as shared. In any 10 minutes:

| Count | Effect, for 10 minutes |
|---|---|
| 5 for one server and purpose | That purpose's `events` requests in that server return `refusalsPaused` |
| 50 for one server | Every request for that server returns `refusalsPaused` |
| 5,000 in total / 8,000 in total | Only `interactive` goes on / nothing does, until the count falls |

A server may have 500 `events` requests waiting. More return `tooBusy`.

### access

```ts
type Capability =
  | 'manageSettings' | 'clearInPlace' | 'deleteThreads' | 'recreateChannel'
  | 'warn' | 'timeout' | 'kick' | 'ban' | 'slowMode' | 'viewHistory' | 'grantRoles' | 'viewServer'
  | 'post' | 'react'; // the last two are only ever checked for the bot
type DiscordPermission =
  | 'viewChannel' | 'readMessageHistory' | 'sendMessages' | 'attachFiles' | 'addReactions' | 'connect'
  | 'manageMessages' | 'manageThreads' | 'manageChannels' | 'manageRoles' | 'manageServer'
  | 'timeoutMembers' | 'kickMembers' | 'banMembers';

interface Access {
  check(actor: Actor, cap: Capability, channel?: ChannelId): Promise<Result<void, AccessError>>;
  checkBot(guild: GuildId, cap: Capability, channel?: ChannelId): Result<void, AccessError>;
  botLacks(guild: GuildId, cap: Capability, channel?: ChannelId): DiscordPermission[]; // from memory; empty when allowed
  checkBotFresh(guild: GuildId, cap: Capability, channel: ChannelId): Promise<Result<void, AccessError>>; // asks Discord
  checkRank(actor: Actor, member: UserId, side?: 'both' | 'actor'): Promise<Result<void, AccessError>>; // default both; 'actor' ignores the bot's own rank. Someone not in the server passes.
  checkGrantable(actor: Actor, roles: RoleId[]): Promise<Result<void, AccessError>>;
  visibleGuilds(user: UserId, candidates: GuildId[]): Promise<GuildId[]>;
}
```

| Capability | Discord permission the actor needs |
|---|---|
| manageSettings | Manage Server |
| clearInPlace | View Channel, Read Message History and Manage Messages in that channel; for voice, also Connect. For a forum, also Manage Threads. |
| deleteThreads | Manage Threads in that channel |
| recreateChannel | View Channel and Manage Channels in that channel |
| warn, timeout | Timeout Members |
| kick / ban | Kick Members / Ban Members |
| slowMode | View Channel and Manage Channels in that channel |
| viewHistory | Any of Timeout, Kick or Ban Members, or Manage Server |
| grantRoles | Manage Roles |
| viewServer | Being a member |
| post | Bot only: View Channel, Send Messages and Attach Files in that channel |
| react | Bot only: View Channel, Read Message History and Add Reactions in that channel |

The bot needs the same permission for each action. To recreate, it also needs every permission named in the
channel's rules, and must be an administrator if any rule allows or denies Manage Permissions. For a wipe, it needs
Manage Threads. The owner and administrators have every permission. A category can be checked like a channel. Automatic
work calls `checkBot` before each request.

### settings

```ts
type Feature = 'general' | 'clearing' | 'moderation' | 'welcome' | 'goodbye' | 'autoRoles' | 'selfRoles' | 'levels';
interface FeatureConfig {
  general: { logChannelId: ChannelId | null; timeZone: string }; // default UTC
  clearing: Record<string, never>;
  moderation: { rule: { warnings: number; punishment: Punishment } | null };
  welcome: { channelId: ChannelId | null; text: string }; // {member} {server} {count}
  goodbye: { channelId: ChannelId | null; text: string }; // the same placeholders
  autoRoles: { roleIds: RoleId[] };
  selfRoles: Record<string, never>;
  levels: { xpPerMessage: number; cooldownSeconds: number; xpPerVoiceMinute: number; excludedChannelIds: ChannelId[]; rewards: { level: number; roleId: RoleId }[] };
}
type Punishment = { kind: 'timeout'; durationMs: number } | { kind: 'kick' } | { kind: 'ban'; durationMs: number | null };
interface Setting<F extends Feature> { enabled: boolean; config: FeatureConfig[F]; revision: number }

interface Settings {
  read<F extends Feature>(guild: GuildId, feature: F): Setting<F>; // internal: never answers a person directly
  view(actor: Actor): Promise<Result<{ [F in Feature]: Setting<F> }, AccessError>>;
  change<F extends Feature>(actor: Actor, feature: F, next: { enabled: boolean; config: FeatureConfig[F] }, revision: number): Promise<Result<Setting<F>, AccessError | SettingsError>>;
  onSwitched(handler: (tx: Tx, guild: GuildId, feature: Feature, enabled: boolean, now: Millis) => void): void;
  channelReplaced(tx: Tx, guild: GuildId, from: ChannelId, to: ChannelId): void;
}
```

`general` cannot be turned off. Changing a rule that kicks or bans also needs that permission. `onSwitched`
handlers run in the same transaction as the change. When clearing is turned off, `app` uses one to hold schedules and call
`clearing.cancelAll`; when it is turned on, to lift that hold.

### journal

```ts
type LogKind = 'moderation' | 'clear' | 'schedule' | 'levels' | 'problem' | 'dataRequest';
interface LogEntry { id: EntityId; kind: LogKind; at: Millis; summary: string; details: Record<string, string | number | null>; posted: boolean }

interface Journal {
  add(tx: Tx, guild: GuildId, entry: { kind: LogKind; summary: string; details: LogEntry['details'] }): EntityId;
  list(actor: Actor, page: PageRequest): Promise<Result<Page<LogEntry>, AccessError>>;
  postPending(now: Millis): Promise<void>;
  prune(now: Millis): void; // entries over 90 days old
  eraseMember(tx: Tx, user: UserId, guild: GuildId | null): void; // null: every server
}
```

`add` always succeeds within its transaction. Entries for one server are posted in order, at least once. In `details`,
people appear only under `member`, `actor` and `author`, and channels only as IDs. `list` leaves out the ID of a channel
the reader cannot see.

### clearing

```ts
type Method = 'inPlace' | 'recreate';
interface ClearFilter { lastN?: number; authorId?: UserId | 'erased'; authorKind?: 'bots' | 'people'; before?: Millis; after?: Millis; keepPinned: boolean }
interface ClearRequest { targets: ChannelId[]; method: Method; filter: ClearFilter } // categories allowed
type Confirmation = 'confirmed' | 'skipped';

interface ClearPreview {
  id: EntityId; expiresAt: Millis; method: Method; filter: ClearFilter;
  channels: { id: ChannelId; name: string; kind: ClearableKind; manyOldMessages: boolean; threadsKept: boolean; selfRoleMessages: number; count: RoughCount | null }[];
  excluded: { id: ChannelId; name: string; reason: AccessError | ClearingError }[];
  warnings: ('newChannelId' | 'webhooksAndInvites' | 'pinsLost' | 'recreateIsFaster' | 'followers' | 'systemChannel' | 'idleChannel' | 'onboarding' | 'onboardingUnknown')[];
}

interface RoughCount { items: number; atLeast: boolean } // messages, or posts in a forum

type ClearStatus = 'queued' | 'running' | 'finished' | 'cancelled';
type TargetState = 'pending' | 'running' | 'done' | 'failed' | 'cancelled';
interface ClearView {
  id: EntityId; status: ClearStatus; clean: boolean | null; method: Method; filter: ClearFilter;
  requestedBy: UserId | null; source: 'command' | 'dashboard' | 'schedule'; confirmation: Confirmation | null;
  createdAt: Millis; finishedAt: Millis | null;
  targets: { channelId: ChannelId; name: string; state: TargetState; deleted: number; countIsMinimum: boolean; threadsDeleted: number; threadsKept: number; undeletable: number; failure: ClearFailure | null; replacementId: ChannelId | null }[];
}

interface Clearing {
  preview(actor: Actor, request: ClearRequest, withCount: boolean): Promise<Result<ClearPreview, AccessError | ClearingError>>;
  start(actor: Actor, previewId: EntityId, confirmation: Confirmation, progress?: ProgressPlace): Promise<Result<ClearView, AccessError | ClearingError>>;
  startScheduled(tx: Tx, guild: GuildId, schedule: EntityId, channels: ChannelId[], filter: ClearFilter): EntityId | null; // null when every channel is busy
  cancel(actor: Actor, id: EntityId): Promise<Result<ClearView, AccessError | ClearingError>>;
  get(actor: Actor, id: EntityId): Promise<Result<ClearView, AccessError | ClearingError>>;
  list(actor: Actor, page: PageRequest): Promise<Result<Page<ClearView>, AccessError>>;
  cancelAll(tx: Tx, guild: GuildId, why: 'botRemoved' | 'featureOff'): void;
  prune(now: Millis): void; // clears that ended over 90 days ago
  eraseMember(tx: Tx, user: UserId, guild: GuildId | null): void; // unfinished clears lose the ID when they end
  run(signal: AbortSignal): Promise<void>; // the engine: resumes unfinished clears, returns after abort
  health(now: Millis): ClearingHealth;
}
interface ClearingHealth { running: number; waiting: number; messagesDeleted: number; longestWithoutProgressMs: number } // targets; messages since startup
interface ProgressPlace { channelId: ChannelId; report(view: ClearView): Promise<boolean> } // false once Discord stops allowing edits
type ChannelReplaced = (tx: Tx, guild: GuildId, from: ChannelId, to: ChannelId) => void; // given to clearing by app
type CountSelfRoles = (guild: GuildId, channel: ChannelId) => number; // given to clearing by app, from roles
```

- `start` rechecks permission for each channel and drops any no longer allowed. It fails only if none is left.
- A clear can be seen or cancelled by someone who could start it now, or who has Manage Server. Others get `notFound`.
- `before` and `after` are exclusive. "Last N" counts the newest N items that match the other filters.
- `authorKind` and `authorId` together are `invalidFilter`. For a forum, `authorKind` goes by `threadStarter`; when that is null
  the post is kept and counted in `threadsKept`.
- With `withCount`, the preview reads at most 1,000 of the newest messages, or posts, in each channel, for at most 5 seconds in
  all, in the `background` lane. It counts those the filter matches; `atLeast` means it did not reach the end. `count` is null when
  not asked for, or when nothing was read in time. Messages in threads are not counted, and the preview says so. Commands
  and the dashboard ask for it unless the confirmation is being skipped.
- A scheduled maximum age is passed as `before`. Reading starts at `before` when that is earlier than the cutoff.
- A target not started because of the hour, the requester or the feature ends as `cancelled` with that failure. When access
  returns `cannotCheck`, the target stays `pending`.
- `refusalsPaused` and `unavailable` never end a target. It waits and goes on.
- A scheduled clear has no hour limit and no requester. If it deleted nothing and met no problem, it adds no log entry.
- `requestedBy` is null for a schedule and after the person's deletion. A blanked filter author shows as `'erased'`.

### schedules

```ts
type Repeat = { kind: 'everyHours'; hours: number } | { kind: 'weekly'; days: (0|1|2|3|4|5|6)[]; time: string }; // "HH:MM", 0 = Sunday
interface ScheduleInput { targets: ChannelId[]; what: { kind: 'wipe' } | { kind: 'olderThan'; ageMs: number }; keepPinned: boolean; repeat: Repeat }
interface ScheduleView extends ScheduleInput { id: EntityId; nextDueAt: Millis | null; holds: Hold[]; createdBy: UserId | null; lastClearId: EntityId | null }
type Hold = 'byAdmin' | 'featureOff' | 'botRemoved'; // paused while any is set
interface SchedulePreview { channels: { id: ChannelId; name: string; selfRoleMessages: number }[]; warnings: ('laterChannelsIncluded' | 'threadsDeleted' | 'pinsLost')[] }

interface Schedules {
  preview(actor: Actor, input: ScheduleInput): Promise<Result<SchedulePreview, AccessError | ScheduleError>>; // shown before confirming
  create(actor: Actor, input: ScheduleInput, confirmed: true): Promise<Result<ScheduleView, AccessError | ScheduleError>>;
  update(actor: Actor, id: EntityId, input: ScheduleInput, confirmed: true): Promise<Result<ScheduleView, AccessError | ScheduleError>>;
  setPaused(actor: Actor, id: EntityId, paused: boolean): Promise<Result<ScheduleView, AccessError | ScheduleError>>;
  remove(actor: Actor, id: EntityId): Promise<Result<void, AccessError | ScheduleError>>;
  list(actor: Actor): Promise<Result<ScheduleView[], AccessError>>;
  tick(now: Millis): void; // skips servers whose picture is missing or not available
  health(now: Millis): { active: number; held: number; late: number; latestByMs: number }; // late: due more than 5 minutes ago
  holdAll(tx: Tx, guild: GuildId, why: 'featureOff' | 'botRemoved'): void; // adds this hold, keeps the others
  liftFeatureHold(tx: Tx, guild: GuildId, now: Millis): void; // lifts only featureOff
  eraseMember(tx: Tx, user: UserId, guild: GuildId | null): void;
  channelReplaced: ChannelReplaced;
}
function nextRun(repeat: Repeat, timeZone: string, after: Millis, anchor: Millis): Millis;
```

Creating, changing and resuming need `manageSettings`, plus `clearInPlace` on every channel and category named and on
every channel now in those categories. A wipe also needs `deleteThreads` on them. A named category gives the warning
`laterChannelsIncluded`. A run logs a channel as new when no recorded clear of the schedule has it as a target. `setPaused(…, false)` lifts `byAdmin` and `botRemoved`, never `featureOff`. The self-role
count comes from the same function `app` gives to clearing.

### moderation

```ts
type ActionKind = 'warn' | 'timeout' | 'untimeout' | 'kick' | 'ban' | 'unban';
interface ActionView {
  id: EntityId; member: UserId; actor: UserId | null; automatic: boolean; // actor is null when automatic, due or erased
  kind: ActionKind; reason: string; durationMs: number | null;
  state: 'due' | 'withdrawn' | 'requested' | 'applied' | 'failed' | 'uncertain'; causedBy: EntityId | null; at: Millis;
  voided: { at: Millis; by: UserId | null } | null;
}
interface WarnOutcome { warning: ActionView; activeWarnings: number; punishment: ActionView | null }

interface Moderation {
  warn(actor: Actor, member: UserId, reason: string): Promise<Result<WarnOutcome, AccessError | ModerationError>>;
  timeout(actor: Actor, member: UserId, durationMs: number, reason: string): Promise<Result<ActionView, AccessError | ModerationError>>;
  removeTimeout(actor: Actor, member: UserId, reason: string): Promise<Result<ActionView, AccessError | ModerationError>>; // checked like timeout
  setSlowMode(actor: Actor, channel: ChannelId, seconds: number): Promise<Result<{ channelId: ChannelId; seconds: number }, AccessError | ModerationError>>; // 0 turns it off
  kick(actor: Actor, member: UserId, reason: string): Promise<Result<ActionView, AccessError | ModerationError>>;
  ban(actor: Actor, member: UserId, durationMs: number | null, reason: string): Promise<Result<ActionView, AccessError | ModerationError>>;
  voidWarning(actor: Actor, id: EntityId): Promise<Result<ActionView, AccessError | ModerationError>>; // may withdraw a due punishment
  applyDue(actor: Actor, id: EntityId): Promise<Result<ActionView, AccessError | ModerationError>>; // checked like giving it directly
  dismissDue(actor: Actor, id: EntityId): Promise<Result<ActionView, AccessError | ModerationError>>; // same check
  history(actor: Actor, filter: { member?: UserId }, page: PageRequest): Promise<Result<Page<ActionView>, AccessError>>;
  onBanRemoved(guild: GuildId, user: UserId): void; // settles a pending unban
  tick(now: Millis): Promise<void>; // due unbans
  reconcile(): Promise<void>; // startup: settles 'requested' records and bans lifted while offline
  afterMemberActions<T>(user: UserId, work: () => T): Promise<T>; // runs once no action on this member is in progress
  eraseMember(tx: Tx, user: UserId, guild: GuildId | null): void; // deletes their records, blanks them as actor and voider, keeps pending unbans
}
```

- `warn` checks the rule's punishment against the actor before saving. If the rule changed meanwhile, it starts over.
- `ban` asks `getBan` first. Not banned: send. The bot's own ban: set, change or remove the end date, send nothing, and keep
  that ban's reference in `ban_ref`. Another's: `alreadyBanned`.
- A ban's reason in Discord is the given reason, the end date if any, and `ref` with the last 10 characters of the record's
  ID, shortened to fit Discord's limit without cutting the reference. A ban is the bot's own if that reference matches a
  ban record or pending unban of this member.
- `removeTimeout` returns `notTimedOut` when no timeout is running, and sends nothing. It does not void the warning that led to it.
- `setSlowMode` returns `unsupportedChannel` where `slowModeSeconds` is null. It concerns no member, so it makes no moderation
  record. A log entry is written once Discord has accepted it.
- `tick` skips servers the bot is not in. It unbans only when the saved reference is in the ban's reason.

### roles

```ts
interface SelfRoleInput { channelId: ChannelId; text: string; style: 'buttons' | 'menu' | 'reactions'; onePick: boolean; options: { roleId: RoleId; label: string; emoji: string | null }[] }
interface SelfRoleView extends SelfRoleInput { id: EntityId; messageId: MessageId | null; missing: boolean }

interface Roles {
  onMemberJoined(guild: GuildId, member: MemberView): Promise<void>; // welcome, and roles unless screening is pending
  onMemberLeft(e: DiscordEvents['memberLeft']): Promise<void>; // goodbye
  onScreeningPassed(guild: GuildId, member: MemberView): Promise<void>;
  onReaction(e: DiscordEvents['reactionChanged']): Promise<void>;
  onChoice(guild: GuildId, user: UserId, messageId: MessageId, optionIds: string[]): Promise<Result<{ added: RoleId[]; removed: RoleId[] }, RolesError>>;
  onMessagesDeleted(guild: GuildId, channel: ChannelId, ids: MessageId[]): void;
  createSelfRole(actor: Actor, input: SelfRoleInput): Promise<Result<SelfRoleView, AccessError | RolesError>>;
  updateSelfRole(actor: Actor, id: EntityId, input: SelfRoleInput): Promise<Result<SelfRoleView, AccessError | RolesError>>;
  repostSelfRole(actor: Actor, id: EntityId): Promise<Result<SelfRoleView, AccessError | RolesError>>;
  removeSelfRole(actor: Actor, id: EntityId): Promise<Result<void, AccessError | RolesError>>;
  listSelfRoles(actor: Actor): Promise<Result<SelfRoleView[], AccessError>>;
  countIn(guild: GuildId, channel: ChannelId): number; // posted and not missing
  channelReplaced: ChannelReplaced;
}
```

A goodbye gives the member's name as plain text and notifies nobody.

Buttons and reactions toggle one role. A menu sets exactly the chosen roles. With one pick, choosing a role removes the group's others.

### levels

```ts
interface RankView { userId: UserId; xp: number; level: number; rank: number; xpIntoLevel: number; xpForNextLevel: number }

interface Levels {
  onMessage(e: DiscordEvents['messagePosted']): Promise<void>;
  onVoicePresence(e: DiscordEvents['voicePresence']): void;
  onMemberJoined(guild: GuildId, user: UserId): Promise<void>; // gives back rewards already earned
  tick(now: Millis): Promise<void>; // each minute: voice credit
  rank(actor: Actor, user: UserId): Promise<Result<RankView | null, AccessError | LevelsError>>;
  leaderboard(actor: Actor, page: PageRequest): Promise<Result<Page<RankView>, AccessError | LevelsError>>;
  adjustXp(actor: Actor, user: UserId, change: number, reason: string): Promise<Result<XpCorrection, AccessError | LevelsError>>;
  eraseMember(tx: Tx, user: UserId, guild: GuildId | null): void;
}
interface XpCorrection { before: number; after: number; level: number; rewardsGiven: RoleId[]; rewardsKept: RoleId[] } // kept: above the new level
function levelForXp(xp: number): number; // L to L+1 costs 5L² + 50L + 100
```

A voice minute counts when at least two people who are not bots are in the channel, and it is neither excluded nor the
server's idle channel. Threads follow their parent's exclusion. Rewards are added and never taken away.

`adjustXp` needs `manageSettings`, a member who is in the server and not a bot, and, unless it is the actor's own XP, `checkRank` for
the actor's side. `change` is added; the result stops at zero. Rewards newly reached must pass `checkGrantable` first. If XP
earned meanwhile brings a further reward into reach, it starts over. The log entry has `member`, `actor`, the change
and the reason.

### identity

```ts
interface Session { userId: UserId; guildIds: GuildId[]; expiresAt: Millis }
interface Identity {
  beginSignIn(returnTo: string): { redirectTo: string; stateCookie: string };
  completeSignIn(code: string, state: string, stateCookie: string): Promise<Result<{ token: string; session: Session; returnTo: string }, IdentityError>>;
  session(token: string): Session | null;
  signOut(token: string): void;
  eraseMember(tx: Tx, user: UserId): void;
}
```

`returnTo` accepts only paths on this dashboard. The Discord token is dropped before `completeSignIn` returns.

### servers

```ts
interface Servers {
  onReady(guildIds: GuildId[], now: Millis): Promise<void>; // finds joins and removals missed while offline, leaves blocked servers
  onJoined(guild: GuildId, now: Millis): Promise<void>; // leaves at once if blocked
  onRemoved(guild: GuildId, now: Millis): void;
  tick(now: Millis): void; // 30-day deletion
  permissionReport(actor: Actor): Promise<Result<PermissionGap[], AccessError>>; // empty: nothing is missing
  myData(user: UserId): { guildId: GuildId; xp: number; warnings: number; punishments: number; mentions: number }[];
  eraseMyData(user: UserId, guild: GuildId | null): Promise<Result<void, StoreError>>; // null: every server, and their sessions
}
```

```ts
interface PermissionGap { feature: Feature; capability: Capability; missing: DiscordPermission[]; channelIds: ChannelId[]; hiddenChannels: number; roleIds: RoleId[] }
```

`permissionReport` needs `manageSettings` and covers features that are on: clearing in every channel it supports, recreating, every
moderation action, posting in each configured channel and self-role message's channel, and reacting where reactions are used.
`channelIds` is empty when something is missing for the whole server. `hiddenChannels` counts channels the reader cannot see. `roleIds`
are roles set up for members that the bot cannot give because they rank above it.

`myData` and `eraseMyData` take the ID of the signed-in person or of whoever used the command, never one from a request. They
need no membership and no permission, and also cover servers the bot was removed from. `eraseMyData` runs every module's
`eraseMember` in one transaction and adds a `dataRequest` log entry to each server, without saying who.

### commands

| Command | Calls | Options |
|---|---|---|
| `/clear` | clearing.preview, start | channels or category (default: here), method, last, user, before, after, from (bots or people), keep-pinned, skip-confirmation (default no) |
| `/clears` | clearing.list, cancel | — |
| `/schedule add`, `list`, `pause`, `resume`, `remove` | schedules; `add` shows its preview first | targets, wipe or age, repeat, keep-pinned |
| `/warn`, `/timeout`, `/kick`, `/ban` | moderation | member, reason; duration for timeout and optionally ban |
| `/untimeout` | moderation.removeTimeout | member, reason |
| `/slowmode` | moderation.setSlowMode | seconds (0 turns it off), channel (default: here) |
| `/history` | moderation.history, voidWarning, applyDue, dismissDue | member |
| `/rank`, `/leaderboard` | levels | member (rank only) |
| `/xp` | levels.adjustXp | member, change (may be negative), reason |
| `/feature` | settings.change | feature, on or off |
| `/settings` | — | links to the dashboard |
| `/my-data delete` | servers.eraseMyData, this server only | asks for confirmation, links to the dashboard for all servers |
| `/about` | — | version, source link, licence |

Commands are hidden from people without the matching permission, but the bot's own check is what decides. Replies are
private, except `/rank` and `/leaderboard`.

### web

JSON under `/api`. All but the first four need a session. Every request that changes something must come from
the dashboard's own origin. `:g` is a server ID. This interface serves only the bot's own dashboard and may change in any
release; it is not a public API.

| Endpoint | Calls |
|---|---|
| `GET /healthz` | Overall state only: connection, database writable, version. No server details. |
| `GET /auth/sign-in`, `GET /auth/callback` | identity |
| `GET /api/about` | version, source link, invite link |
| `POST /auth/sign-out`, `GET /api/me` | identity, access.visibleGuilds |
| `GET`, `DELETE /api/me/data`; `DELETE /api/me/data/:g` | servers.myData, eraseMyData. Needs a session, not membership. |
| `GET /api/servers/:g` | channels, roles and what the person may do here |
| `GET /api/servers/:g/settings`, `PUT .../settings/:feature` | settings.view, change |
| `POST .../clears/preview`, `POST .../clears`, `GET .../clears`, `GET .../clears/:id`, `POST .../clears/:id/cancel` | clearing |
| `POST .../schedules/preview`; `GET`, `POST .../schedules`; `PUT`, `DELETE .../schedules/:id`; `POST .../schedules/:id/pause`, `.../resume` | schedules |
| `GET .../permissions` | servers.permissionReport |
| `PUT .../channels/:c/slow-mode` | moderation.setSlowMode |
| `POST .../members/:u/xp` | levels.adjustXp |
| `POST .../members/:u/warn`, `/timeout`, `/untimeout`, `/kick`, `/ban`; `GET .../history`; `POST .../warnings/:id/void`; `POST .../punishments/:id/apply`, `.../dismiss` | moderation |
| `GET .../log` | journal.list |
| `GET`, `POST .../self-roles`; `PUT`, `DELETE .../self-roles/:id`; `POST .../self-roles/:id/repost` | roles |
| `GET .../leaderboard` | levels.leaderboard |

Errors return `{ code, message, details }`. Status codes: 400 invalid, 401 no session, 403 not allowed, 404 not found or not
visible, 409 conflict, 429 too many, 503 Discord or database unavailable.

### app

Container commands: `start` (default), `backup <path>`, `check` (tests the configuration, starts nothing).

| Setting | Meaning |
|---|---|
| `DISCORD_TOKEN`, `DISCORD_CLIENT_SECRET` | Required. Each may instead be read from a file, by adding `_FILE` to the name. |
| `PUBLIC_URL` | Required. Must be `https://`, except on the same machine. |
| `DATA_DIR` | Default `/data` |
| `PORT` | Default 8080 |
| `METRICS_PORT` | Optional, off by default. Serves `GET /metrics` on that port, with no sign-in. The supplied Compose file does not publish it. |
| `BLOCKED_GUILD_IDS` | Optional, comma-separated |
| `SOURCE_URL` | Default: this project at the running version |

`/metrics` answers in the Prometheus text format with the figures from `discord.health`, `clearing.health` and
`schedules.health`, whether the database is writable, and the number of servers.

### Limits

| Thing | Limit |
|---|---|
| Channels in one clear / unfinished clears per server | 100 / 10 |
| Targets working at once per server / time to start after confirming | 3 / 1 hour |
| Automatic requests waiting per server | 500 |
| Kept: ended clears and log entries / pre-upgrade copy | 90 days / 30 days |
| Rough count in a preview | 1,000 messages per channel, 5 seconds in all |
| Schedules per server / shortest repeat | 25 / 1 hour |
| Reason / welcome and goodbye text / self-role text | 400 / 1,500 / 1,500 characters |
| Self-role messages per server | 50 |
| Options per self-role message | 25 for buttons and menus, 20 for reactions |
| Automatic roles / level rewards | 10 / 50 |
| Timeout / temporary ban / slow mode | 28 days / 1 minute to 5 years / 0 seconds to 6 hours |
| Warning limit in a rule | 1 to 50 |
| One XP correction | 1,000,000 up or down |
| XP per message / cooldown / XP per voice minute | 0–1,000 / 0–3,600 seconds / 0–1,000; defaults 20 / 60 / 5 |

## Persisted schemas

SQLite. Foreign keys are enforced. IDs are text and times are integers in UTC milliseconds.

```sql
CREATE TABLE guild (
  id TEXT PRIMARY KEY, joined_at INTEGER NOT NULL, removed_at INTEGER
);
CREATE TABLE feature_setting (
  guild_id TEXT NOT NULL REFERENCES guild(id) ON DELETE CASCADE,
  feature TEXT NOT NULL, enabled INTEGER NOT NULL, config TEXT NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY (guild_id, feature)
);
CREATE TABLE schedule (
  id TEXT PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guild(id) ON DELETE CASCADE,
  max_age_ms INTEGER, keep_pinned INTEGER NOT NULL, repeat TEXT NOT NULL, anchor_at INTEGER NOT NULL,
  held_by_admin INTEGER NOT NULL DEFAULT 0 CHECK (held_by_admin IN (0,1)),
  held_feature_off INTEGER NOT NULL DEFAULT 0 CHECK (held_feature_off IN (0,1)),
  held_bot_removed INTEGER NOT NULL DEFAULT 0 CHECK (held_bot_removed IN (0,1)),
  next_due_at INTEGER, created_by TEXT, -- empty after that person's deletion
  CHECK ((held_by_admin + held_feature_off + held_bot_removed = 0) = (next_due_at IS NOT NULL))
);
CREATE INDEX schedule_due ON schedule(next_due_at) WHERE next_due_at IS NOT NULL;
CREATE TABLE schedule_target (
  schedule_id TEXT NOT NULL REFERENCES schedule(id) ON DELETE CASCADE, channel_id TEXT NOT NULL,
  PRIMARY KEY (schedule_id, channel_id)
);
CREATE TABLE clear (
  id TEXT PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guild(id) ON DELETE CASCADE,
  requested_by TEXT, source TEXT NOT NULL CHECK (source IN ('command','dashboard','schedule')),
  schedule_id TEXT REFERENCES schedule(id) ON DELETE SET NULL,
  method TEXT NOT NULL CHECK (method IN ('inPlace','recreate')),
  filter TEXT NOT NULL, cutoff_id TEXT NOT NULL,
  confirmation TEXT CHECK (confirmation IN ('confirmed','skipped')),
  status TEXT NOT NULL CHECK (status IN ('queued','running','finished','cancelled')),
  progress_channel_id TEXT, progress_message_id TEXT,
  created_at INTEGER NOT NULL, cancel_requested_at INTEGER, finished_at INTEGER,
  erase_on_finish TEXT, -- JSON list of member IDs
  CHECK (source <> 'schedule' OR method = 'inPlace'),
  CHECK ((source = 'schedule') = (confirmation IS NULL))
);
CREATE INDEX clear_by_guild ON clear(guild_id, id);
CREATE INDEX clear_by_end ON clear(finished_at) WHERE finished_at IS NOT NULL;
CREATE TABLE clear_target (
  clear_id TEXT NOT NULL REFERENCES clear(id) ON DELETE CASCADE, position INTEGER NOT NULL,
  channel_id TEXT NOT NULL, channel_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text','announcement','forum','voice')),
  state TEXT NOT NULL CHECK (state IN ('pending','running','done','failed','cancelled')),
  phase TEXT CHECK (phase IN ('floor','threads','messages','create','deleteOld','finish')),
  include_threads INTEGER NOT NULL, floor_id TEXT, cursor_id TEXT,
  thread_id TEXT, -- the thread being cleared inside; cursor_id then belongs to it
  deleted INTEGER NOT NULL DEFAULT 0, threads_deleted INTEGER NOT NULL DEFAULT 0,
  threads_kept INTEGER NOT NULL DEFAULT 0, undeletable INTEGER NOT NULL DEFAULT 0, count_is_minimum INTEGER NOT NULL DEFAULT 0,
  failure TEXT, snapshot TEXT, temporary_tag TEXT, create_after INTEGER, replacement_id TEXT,
  PRIMARY KEY (clear_id, position)
);
CREATE UNIQUE INDEX one_clear_per_channel ON clear_target(channel_id) WHERE state IN ('pending','running');
CREATE TABLE moderation_action (
  id TEXT PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guild(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL, actor_id TEXT, automatic INTEGER NOT NULL CHECK (automatic IN (0,1)),
  kind TEXT NOT NULL CHECK (kind IN ('warn','timeout','untimeout','kick','ban','unban')),
  reason TEXT NOT NULL, duration_ms INTEGER,
  state TEXT NOT NULL CHECK (state IN ('due','withdrawn','requested','applied','failed','uncertain')),
  caused_by TEXT REFERENCES moderation_action(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL, voided_at INTEGER, voided_by TEXT,
  CHECK (automatic = 0 OR actor_id IS NULL)
);
CREATE UNIQUE INDEX one_due_per_member ON moderation_action(guild_id, member_id) WHERE state = 'due';
CREATE INDEX action_by_member ON moderation_action(guild_id, member_id, id);
CREATE TABLE pending_unban (
  guild_id TEXT NOT NULL REFERENCES guild(id) ON DELETE CASCADE, member_id TEXT NOT NULL,
  action_id TEXT REFERENCES moderation_action(id) ON DELETE SET NULL,
  ban_ref TEXT NOT NULL, -- found in the ban's reason in Discord
  due_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, member_id)
);
CREATE TABLE self_role_message (
  id TEXT PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guild(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL, message_id TEXT UNIQUE, text TEXT NOT NULL,
  style TEXT NOT NULL CHECK (style IN ('buttons','menu','reactions')),
  one_pick INTEGER NOT NULL, missing INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE self_role_option (
  self_role_id TEXT NOT NULL REFERENCES self_role_message(id) ON DELETE CASCADE, position INTEGER NOT NULL,
  role_id TEXT NOT NULL, label TEXT NOT NULL, emoji TEXT,
  PRIMARY KEY (self_role_id, position), UNIQUE (self_role_id, role_id)
);
CREATE TABLE member_xp (
  guild_id TEXT NOT NULL REFERENCES guild(id) ON DELETE CASCADE, user_id TEXT NOT NULL,
  xp INTEGER NOT NULL CHECK (xp >= 0), last_message_credit_at INTEGER,
  PRIMARY KEY (guild_id, user_id)
);
CREATE INDEX xp_ranking ON member_xp(guild_id, xp DESC, user_id);
CREATE TABLE log_entry (
  id TEXT PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guild(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, summary TEXT NOT NULL, details TEXT NOT NULL, created_at INTEGER NOT NULL,
  posted_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER
);
CREATE INDEX log_by_age ON log_entry(created_at);
CREATE INDEX log_unposted ON log_entry(guild_id, id) WHERE next_attempt_at IS NOT NULL;
CREATE TABLE dashboard_session (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, guild_ids TEXT NOT NULL, expires_at INTEGER NOT NULL
);
```

**Existing data.** There is none before the first release. After that, each change is a numbered, one-way upgrade
applied at startup in one transaction, after a copy of the database is saved beside it. The version is kept in the
database itself. A program older than the database refuses to open it.

**JSON columns** (`config`, `filter`, `erase_on_finish`, `repeat`, `failure`, `snapshot`, `details`, `guild_ids`) are validated on
reading as well as writing. An unreadable setting disables that feature for that server and is logged. It never
stops the program.

**Member deletion.** Every place that holds a person's ID, and what `eraseMyData` does with it:

| Place | What happens |
|---|---|
| `member_xp`, `dashboard_session` | Rows deleted. Sessions only when every server is chosen. |
| `moderation_action.member_id` | Rows deleted, in every state |
| `moderation_action.actor_id`, `voided_by` | Blanked |
| `schedule.created_by` | Blanked |
| `clear.requested_by`, `filter.authorId` | Blanked if the clear has ended. Otherwise added to `erase_on_finish` and blanked in the transaction that ends it, before its log entry is written. |
| `clear_target.snapshot` | May name members in permission rules. Dropped when the target ends. |
| `log_entry.details` | `member`, `actor` and `author` blanked. Summaries never contain names or IDs. |
| `pending_unban` | Kept until the ban ends |
| Pre-upgrade copy | Gone within 30 days |

## Error semantics

Every error is a value with a `code`, returned rather than thrown. A thrown exception means a bug: it is logged,
the operation is reported as failed, and the program carries on. An exception inside a transaction undoes it.

```ts
type AppError = StoreError | DiscordError | AccessError | SettingsError | ClearingError | ScheduleError
  | ModerationError | RolesError | LevelsError | IdentityError;

type StoreError = { module: 'store' } & (
  | { code: 'alreadyOpen' } | { code: 'newerSchema'; found: number; supported: number }
  | { code: 'damaged' } | { code: 'upgradeFailed'; copyAt: string } | { code: 'notWritable' });
type DiscordError = { module: 'discord' } & (
  | { code: 'unavailable'; mayHaveHappened: boolean } | { code: 'forbidden' } | { code: 'notFound' }
  | { code: 'refusalsPaused'; until: Millis } | { code: 'tooBusy' }
  | { code: 'rejected'; discordCode: number } | { code: 'badToken' } | { code: 'accessNotEnabled'; which: 'serverMembers' });
type AccessError = { module: 'access' } & (
  | { code: 'actorMissing'; capability: Capability; channelId?: ChannelId }
  | { code: 'botMissing'; capability: Capability; channelId?: ChannelId }
  | { code: 'actorOutranked' } | { code: 'botOutranked' } | { code: 'protectedMember' } // owner, bot or self
  | { code: 'roleNotGrantable'; roleId: RoleId } | { code: 'notInServer' }
  | { code: 'cannotCheck' }); // Discord unavailable: treated as "no"
type SettingsError = { module: 'settings' } & (
  | { code: 'invalid'; field: string; problem: string } | { code: 'outdated'; current: Setting<Feature> } | { code: 'notWritable' });
type ClearingError = { module: 'clearing' } & (
  | { code: 'featureOff' } | { code: 'nothingToClear' } | { code: 'unsupportedChannel' } | { code: 'channelBusy'; clearId: EntityId }
  | { code: 'recreateWithFilter' } | { code: 'cannotCopyPermissions'; needsAdministrator: boolean } | { code: 'protectedChannel' } | { code: 'invalidFilter'; field: string }
  | { code: 'previewExpired' } | { code: 'tooMany'; limit: number } | { code: 'notFound' } | { code: 'tooLateToCancel' } | { code: 'notWritable' });
type ClearFailure =
  | { code: 'forbidden'; capability: Capability } | { code: 'channelLimit' } | { code: 'protectedChannel' }
  | { code: 'spareChannelLeft'; channelId: ChannelId } | { code: 'rejected'; discordCode: number } | { code: 'botRemoved' }
  | { code: 'expired' } | { code: 'requesterNotAllowed' } | { code: 'featureOff' }
  | { code: 'temporaryNameLeft'; channelId: ChannelId } | { code: 'replacementGone' } | { code: 'severalReplacements'; channelIds: ChannelId[] };
type ScheduleError = { module: 'schedules' } & (
  | { code: 'featureOff' } | { code: 'invalid'; field: string; problem: string } | { code: 'tooMany'; limit: number } | { code: 'notFound' } | { code: 'notWritable' });
type ModerationError = { module: 'moderation' } & (
  | { code: 'featureOff' } | { code: 'invalidDuration' } | { code: 'reasonTooLong' } | { code: 'notWarning' } | { code: 'notDue' } | { code: 'notTimedOut' } | { code: 'unsupportedChannel' } | { code: 'alreadyBanned' } | { code: 'notFound' }
  | { code: 'notApplied'; actionId: EntityId; cause: DiscordError } | { code: 'notWritable' });
type RolesError = { module: 'roles' } & (
  | { code: 'featureOff' } | { code: 'invalid'; field: string; problem: string } | { code: 'tooMany'; limit: number }
  | { code: 'notFound' } | { code: 'cannotPost'; cause: DiscordError } | { code: 'cannotGrant'; roleId: RoleId } | { code: 'notWritable' });
type LevelsError = { module: 'levels' } & ({ code: 'featureOff' } | { code: 'invalid'; field: string; problem: string } | { code: 'notWritable' });
type IdentityError = { module: 'identity' } & ({ code: 'stateMismatch' } | { code: 'declined' } | { code: 'unavailable' });
```

| Error | Raised when | Retry? | What the caller does |
|---|---|---|---|
| store `alreadyOpen` | Another copy holds the database | No | Exit with a clear message |
| store `newerSchema`, `damaged`, `upgradeFailed` | At startup | No | Stay idle, report unhealthy, name the copy to restore |
| `notWritable` (any module) | Saving failed before an action | Yes, once space is free | Say nothing was done; pause clears and test again each minute |
| discord `unavailable` | No answer, or repeated server errors | Reads and deletes: yes. Others: only if `mayHaveHappened` is false. | Clears wait and continue; others report it |
| discord `forbidden` | Permission missing or role order | No | Name the permission; stop the target |
| discord `refusalsPaused`, `tooBusy` | Too many refusals, or too much automatic work waiting | Clears, unbans and log posts: yes, later. Others: no. | Commands say when to try again; dropped automatic work is counted in the log |
| discord `notFound` | The thing is gone | No | Success for deletes and unbans; otherwise mark missing |
| discord `rejected` | Discord refused the content of a request | No | Report the code. For a bulk delete refused over age, delete singly. |
| discord `badToken`, `accessNotEnabled` | Connecting | No | Stay idle and say which setting to fix |
| access, except `cannotCheck` | Actor or bot is not allowed | No | Explain in plain words. Never reveal a channel the actor cannot see. |
| access `cannotCheck` | Discord could not be asked | Yes | Refuse for now |
| settings `outdated` | Someone saved first | After reloading | Show the newer version |
| clearing `cannotCopyPermissions`, `protectedChannel` | Preview of a recreate | After changing the bot's rights; never for a protected channel | Leave the channel out, say why, offer clearing in place |
| clearing `channelBusy` | Channel has an unfinished clear | When it ends | Link to that clear |
| clearing `previewExpired` | Used, too old, or the bot restarted | With a new preview | Ask again |
| clearing `tooLateToCancel` | Finished, or a recreate is past the point of no return | No | Show the current state |
| moderation `alreadyBanned` | Someone else's ban is in place | After lifting it in Discord | Say so; nothing was changed |
| moderation `notTimedOut` | The timeout has already ended or was removed | No | Say so; nothing was changed |
| moderation `notApplied` | Discord refused or failed; the record is kept | By the moderator | Show the cause |
| identity, all | Sign-in failed | By the person | Offer sign-in again |
| Any `featureOff`, `invalid…`, `tooMany`, `notFound`, and the rest | The request itself is wrong | After changing it | Show the field or limit |

## Unresolved

- **`InteractionView`**: its shape follows the Discord library chosen in the first slice. It must give the actor, the command
  or component, its options, a private reply that can carry a text file, and an edit that reports when it stops working.
- **`Tx` query methods**: added by each slice as it needs them. Only the owning module calls the queries on its tables;
  server and member deletion go through the surfaces above.
- **`ChannelSnapshot.properties`**: the exact list comes from Discord's channel fields for each kind, checked on a test
  server.
- **Whether single deletion works on messages older than two weeks.** Not stated by Discord. The first slice proves it
  before anything else is built.
- **Whether `fromBot` is filled in without access to message text.** Discord's documentation says so. The slice that adds
  filters proves it.
- **Whether `memberLeft` still carries the member's name.** The slice that adds goodbyes proves it.
- **Scope of `eraseMyData`** may widen once Discord's developer policy has been read.
