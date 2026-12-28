import { type Access, type AccessError, type Capability, type DiscordPermission, manageMessages, manageServer, needed } from '../access/index.ts';
import { type Clearing, type ClearingError, type ClearPreview, type ClearView, type Confirmation, isWipe, mostUnfinished, type RoughCount } from '../clearing/index.ts';
import type { Actor, ChannelId, EntityId, Log, Millis, RoleId, UserId } from '../core/index.ts';
import { type CommandDefinition, type DiscordClient, fitMessage, type InteractionView, isPassing, type OutgoingMessage } from '../discord/index.ts';
import type { Settings, SettingsError } from '../settings/index.ts';
import { type MyDataNeeds, myDataCommands, myDataDefinition } from './my-data.ts';
import { describe, filterOptions, invalidText, readFilter } from './filter.ts';
import type { Roles } from '../roles/index.ts';
import type { Schedules } from '../schedules/index.ts';
import { type Levels, type LevelsError, longestXpReason } from '../levels/index.ts';
import type { Moderation } from '../moderation/index.ts';
import { moderationCommands, moderationDefinitions } from './moderation.ts';
import { faster, methodOption, methodOptions, permissionsFor, readMethod, recreatePreview, recreateText, severalRecreated, selfRoleLines } from './recreate.ts';
import { scheduleCommands, scheduleDefinition } from './schedule.ts';
import { readTargets, targetOptions } from './targets.ts';

const skipOption = 'skip-confirmation';
export const definitions: CommandDefinition[] = [
  {
    name: 'clear', description: 'Delete all messages in one or more channels, or only some. Shows what will happen first.', neededPermissions: manageMessages,
    options: [...targetOptions, ...filterOptions, ...methodOptions, { name: skipOption, kind: 'switch', description: 'Start at once, without asking. Deleted messages cannot be brought back.' }],
  },
  scheduleDefinition(manageServer),
  ...moderationDefinitions,
  { name: 'clears', description: 'Show running and past clears, and stop a running one.', neededPermissions: manageMessages },
  {
    name: 'feature', description: 'Turn a feature of the bot on or off in this server.', neededPermissions: manageServer,
    options: [
      { name: 'feature', kind: 'text', description: 'Which feature', choices: [
        { name: 'clearing', value: 'clearing' }, { name: 'moderation', value: 'moderation' }, { name: 'welcome', value: 'welcome' },
        { name: 'goodbye', value: 'goodbye' }, { name: 'automatic roles', value: 'autoRoles' }, { name: 'self roles', value: 'selfRoles' },
        { name: 'levels', value: 'levels' },
      ] },
      { name: 'state', kind: 'text', description: 'On or off', choices: [{ name: 'on', value: 'on' }, { name: 'off', value: 'off' }] },
    ],
  },
  {
    name: 'rank', description: 'Show your level and XP, or those of another member.', neededPermissions: null, public: true,
    options: [{ name: 'member', kind: 'person', description: 'Whose. Yours when left out.' }],
  },
  { name: 'leaderboard', description: 'Show who has the most XP in this server.', neededPermissions: null, public: true },
  { name: 'settings', description: 'Open the settings of this server on the dashboard.', neededPermissions: manageServer },
  {
    name: 'xp', description: 'Add to or take from the XP of a member.', neededPermissions: manageServer,
    options: [
      { name: 'member', kind: 'person', description: 'Whose.' },
      { name: 'change', kind: 'number', description: 'How much XP to add. A number below 0 takes some away.' },
      { name: 'reason', kind: 'text', description: `Why, for the log. At most ${longestXpReason} characters.` },
    ],
  },
  myDataDefinition,
  { name: 'about', description: 'Show the version of this bot, its licence and where its source is.', neededPermissions: null },
];

const switchable = ['clearing', 'moderation', 'welcome', 'goodbye', 'autoRoles', 'selfRoles', 'levels'] as const;
const switchedNames = { moderation: 'Moderation is', welcome: 'The welcome is', goodbye: 'The goodbye is', autoRoles: 'Automatic roles are', selfRoles: 'Self roles are', levels: 'Levels are' };

/** As many as surely fit in one message. */
const clearsShown = 8;
/** With more channels than this, only their number is said when a clear starts. */
const channelsNamed = 10;
const leadersShown = 10;

const permissionNames: Record<DiscordPermission, string> = {
  manageServer: 'Manage Server', manageMessages: 'Manage Messages', viewChannel: 'View Channel', readMessageHistory: 'Read Message History',
  manageThreads: 'Manage Threads', connect: 'Connect', manageChannels: 'Manage Channels', timeoutMembers: 'Timeout Members', kickMembers: 'Kick Members', banMembers: 'Ban Members', manageRoles: 'Manage Roles', addReactions: 'Add Reactions', sendMessages: 'Send Messages', attachFiles: 'Attach Files',
};
const list = (permissions: readonly DiscordPermission[]): string => permissions.map((p) => `**${permissionNames[p]}**`).join(', ');
const counted = (count: number, one: string): string => `${count.toLocaleString('en-US')} ${one}${count === 1 ? '' : 's'}`;
const messages = (count: number): string => counted(count, 'message');
const posts = (count: number): string => counted(count, 'post');

function countText(count: RoughCount | null, inForum: boolean): string {
  if (count === null) return 'I could not count them in time.';
  if (count.items > 0) return `Right now that is ${count.atLeast ? 'at least ' : ''}${(inForum ? posts : messages)(count.items)}.`;
  return count.atLeast ? `I found none among the newest ${inForum ? 'posts' : 'messages'}, and did not look further back yet.` : 'Right now there are none.';
}

const and = (parts: string[]): string => parts.join(', ').replace(/, ([^,]*)$/, ' and $1');

type Names = ReadonlyMap<ChannelId, string>;

/** In a file Discord shows no mentions, times or bold text. A channel without a known name keeps its number. */
export function fit(text: string, names: Names): OutgoingMessage {
  return fitMessage(text, text
    .replace(/<#(\d+)>/g, (_, id: string) => (names.get(id as ChannelId) ? `#${names.get(id as ChannelId)}` : `channel ${id}`))
    .replace(/<@(\d+)>/g, 'user $1')
    .replace(/<t:(\d+):\w>/g, (_, seconds: string) => `${new Date(Number(seconds) * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`)
    .replaceAll('**', ''));
}

function totalText(channels: ClearPreview['channels']): string {
  const sum = (inForums: boolean): number => channels.reduce((all, c) => all + ((c.kind === 'forum') === inForums ? (c.count?.items ?? 0) : 0), 0);
  const uncounted = channels.filter((c) => c.count === null).length;
  if (uncounted === channels.length) return 'I could not count them in time.';
  const found = [...(sum(false) > 0 ? [messages(sum(false))] : []), ...(sum(true) > 0 ? [posts(sum(true))] : [])];
  const isMinimum = channels.some((c) => c.count === null || c.count.atLeast);
  const total = found.length > 0 ? `Right now that is ${isMinimum ? 'at least ' : ''}${and(found)}.` : isMinimum ? 'I found none so far, and did not look at everything yet.' : 'Right now there are none.';
  return uncounted === 0 ? total : `${total} ${counted(uncounted, 'channel')} could not be counted in time.`;
}

/** The lists come last, because the end is what a long text loses. */
function severalPreviewText(preview: ClearPreview, why: (left: ClearPreview['excluded'][number]) => string): string {
  const { channels, excluded, filter } = preview;
  const only = channels.length === 1 ? channels[0] : undefined;
  const forums = channels.filter((c) => c.kind === 'forum');
  const withThreads = channels.filter((c) => c.kind === 'text' || c.kind === 'announcement');
  const kept = withThreads.filter((c) => c.threadsKept);
  const newer = `One with something ${filter.keepPinned ? 'pinned or ' : ''}posted after you confirm stays, with only that.`;
  const count = ({ kind, count: c }: ClearPreview['channels'][number]): string => (c === null ? 'not counted' : `${c.atLeast ? 'at least ' : ''}${(kind === 'forum' ? posts : messages)(c.items)}`);
  const left = excluded.length === 0 ? [] : [`\n**Not ${preview.method === 'recreate' ? 'replaced' : 'cleared'} (${excluded.length}):**`, ...excluded.map((e) => `- <#${e.id}>: ${why(e)}`)];
  if (preview.method === 'recreate') {
    return [
      ...recreatePreview(preview, totalText(channels)),
      ...(only ? [] : ['At most 3 channels of a server are worked on at a time. One that is not done within an hour is left alone.']),
      `\n**To replace (${channels.length}):**`, ...channels.map((c) => `- <#${c.id}>: ${count(c)}`), ...left,
    ].join('\n');
  }
  return [
    `Delete ${describe(filter, only ? `<#${only.id}>` : `each of these ${channels.length} channels`, forums.length === channels.length)}?`,
    `${totalText(channels)}${withThreads.length === 0 ? '' : ' Messages in threads are not counted.'}`,
    ...(excluded.length === 0 ? [] : [`${counted(excluded.length, 'more channel')} will not be cleared, for the reasons below.`]),
    `Method: in place. The channels stay${forums.length === channels.length ? '' : ', and their messages are deleted. Those older than 14 days go one at a time, which is slow'}.`,
    ...(forums.length === 0 ? [] : [`In a forum, posts are deleted with all their replies, also those by other people. ${newer}`]),
    ...(forums.length === 0 || filter.authorKind === undefined ? [] : ['A post whose first message is gone stays too, because I cannot tell who started it.']),
    ...(withThreads.length === 0 ? [] : [!isWipe(filter) ? 'Threads and what is in them stay.' : kept.length === withThreads.length
      ? 'Threads stay as they are, because you do not have **Manage Threads**.'
      : `Threads are deleted too${kept.length === 0 ? '' : ', except where the list says that they stay'}. ${newer}`]),
    ...(only ? [] : ['At most 3 channels of a server are cleared at a time. One that is not started within an hour is left alone.']),
    ...(preview.warnings.includes('recreateIsFaster') ? [faster] : []),
    ...selfRoleLines(channels),
    'Anything posted after you confirm stays. **What is deleted cannot be brought back.**',
    `\n**To clear (${channels.length}):**`,
    ...channels.map((c) => `- <#${c.id}>: ${count(c)}${isWipe(filter) && kept.includes(c) && kept.length < withThreads.length ? ', threads stay' : ''}`),
    ...left,
  ].join('\n');
}

function forumPreviewText(filter: ClearPreview['filter'], where: string, count: RoughCount | null): string {
  return [
    `Delete ${describe(filter, where, true)}?`,
    countText(count, true),
    'Method: in place. The forum stays, and these posts are deleted with all their replies, also those by other people.',
    `One with something ${filter.keepPinned ? 'pinned or ' : ''}posted after you confirm stays, with only that.${filter.keepPinned ? ' Pinned posts stay as they are.' : ''}`,
    ...(filter.authorKind === undefined ? [] : ['A post whose first message is gone stays too, because I cannot tell who started it.']),
    'Anything posted after you confirm stays. **Deleted posts cannot be brought back.**',
  ].join('\n');
}

function previewText(preview: ClearPreview): string {
  if (preview.method === 'recreate') return recreatePreview(preview, countText(preview.channels[0]?.count ?? null, preview.channels[0]?.kind === 'forum')).join('\n');
  const pinned = preview.filter.keepPinned;
  const where = preview.channels.map((c) => `<#${c.id}>`).join(', ');
  const forum = preview.channels.find((c) => c.kind === 'forum');
  if (forum) return forumPreviewText(preview.filter, where, forum.count);
  const threads = preview.channels.filter((c) => c.kind !== 'voice');
  return [
    `Delete ${describe(preview.filter, where, false)}?`,
    [...preview.channels.map((c) => countText(c.count, false)), ...(threads.length === 0 ? [] : ['Messages in threads are not counted.'])].join(' '),
    'Method: in place. The channel stays, and its messages are deleted. Those older than 14 days go one at a time, which is slow.',
    ...(threads.length === 0 ? [] : [!isWipe(preview.filter) ? 'Threads and what is in them stay.' : threads.some((c) => c.threadsKept)
      ? 'Threads stay as they are, because you do not have **Manage Threads**.'
      : `Threads are deleted too. One with something ${pinned ? 'pinned or ' : ''}posted after you confirm stays, with only that.`]),
    ...(preview.warnings.includes('recreateIsFaster') ? [faster] : []),
    ...selfRoleLines(preview.channels),
    'Anything posted after you confirm stays. **Deleted messages cannot be brought back.**',
  ].join('\n');
}

type Target = ClearView['targets'][number];
type Lacks = (cap: Capability, channel: ChannelId) => DiscordPermission[];

function clearText(view: ClearView, lacks: Lacks): string {
  if (view.method === 'recreate') {
    const lacking: Parameters<typeof recreateText>[2] = (failure, t) => list(permissionsFor(failure, t, lacks(failure.capability, t.channelId)));
    return view.targets.length > 1 ? severalRecreated(view, lacking).join('\n') : view.targets.map((t) => recreateText(view, t, lacking)).join('\n');
  }
  if (view.targets.length > 1) return severalText(view, lacks).join('\n');
  return view.targets.map((t) => targetText(view, t, lacks)).join('\n');
}

const waits = (t: Target): boolean => t.state === 'pending' || t.state === 'running';
const isClean = (t: Target): boolean => t.state === 'done' && t.undeletable === 0;

/** The line for all channels together, then one for each: those in work, or at the end all of them, with the unfinished ones first. */
function severalText(view: ClearView, lacks: Lacks): [string, ...string[]] {
  const { targets } = view;
  const sum = (part: (t: Target) => number): number => targets.reduce((all, t) => all + part(t), 0);
  const threads = sum((t) => (t.kind === 'forum' ? 0 : t.threadsDeleted));
  const inForums = sum((t) => (t.kind === 'forum' ? t.threadsDeleted : 0));
  const items = and([messages(sum((t) => t.deleted)), ...(threads > 0 ? [counted(threads, 'thread')] : []), ...(inForums > 0 ? [posts(inForums)] : [])]);
  const count = `${targets.some((t) => t.countIsMinimum) ? 'at least ' : ''}${items}`;
  if (view.finishedAt !== null) {
    const clean = targets.filter(isClean);
    return [
      `Deleted ${count} in a clear of ${targets.length} channels.${clean.length === targets.length ? '' : ` ${counted(targets.length - clean.length, 'channel')} not cleared to the end:`}`,
      ...[...targets.filter((t) => !isClean(t)), ...clean].map((t) => `- ${targetText(view, t, lacks)}`),
    ];
  }
  if (view.status === 'cancelled') return [`Cancelling the clear of ${targets.length} channels: ${count} deleted so far.`];
  const working = targets.filter((t) => t.state === 'running');
  const waiting = targets.filter((t) => t.state === 'pending').length;
  return [
    `Clearing ${targets.length} channels: ${count} deleted so far. Ended: ${targets.length - working.length - waiting}, in work: ${working.length}, waiting: ${waiting}.`,
    ...targets.filter((t) => t.state === 'running' || (!waits(t) && !isClean(t))).map((t) => `- ${targetText(view, t, lacks)}`),
  ];
}

function targetText(view: ClearView, t: Target, lacks: Lacks): string {
  const inForum = t.kind === 'forum';
  const items = inForum
    ? `${posts(t.threadsDeleted)}${t.deleted > 0 ? ` and ${messages(t.deleted)} in posts that stay` : ''}`
    : `${messages(t.deleted)}${t.threadsDeleted > 0 ? ` and ${counted(t.threadsDeleted, 'thread')}` : ''}`;
  const count = `${t.countIsMinimum ? 'at least ' : ''}${items}`;
  if (view.finishedAt === null && t.state === 'pending') return `Waiting for other clears to end: <#${t.channelId}>.`;
  if (view.finishedAt === null && (t.state === 'running' || view.status === 'cancelled')) return `${t.state === 'cancelled' ? 'Cancelling the clear of' : 'Clearing'} <#${t.channelId}>: ${count} deleted so far.`;
  const lines = [`Deleted ${count} from <#${t.channelId}>.`];
  if (t.threadsKept > 0) {
    const unknown = inForum && view.filter.authorKind !== undefined ? ', or because the first message is gone' : '';
    lines.push(`${(inForum ? posts : (n: number) => counted(n, 'thread'))(t.threadsKept)} kept, for something newer${view.filter.keepPinned ? ' or pinned' : ''}${unknown}.`);
  }
  if (t.undeletable > 0) lines.push(`${messages(t.undeletable)} could not be deleted.`);
  if (t.failure?.code === 'forbidden') {
    // What the bot remembers can be a moment behind Discord; then it names all that clearing needs.
    lines.push(`Stopped: I no longer have ${list(permissionsFor(t.failure, t, lacks(t.failure.capability, t.channelId)))} there.`);
  } else if (t.failure?.code === 'rejected') lines.push(`Stopped: Discord refused with code ${t.failure.discordCode}.`);
  else if (t.failure?.code === 'expired') lines.push('Not started within an hour after it was confirmed, so it was left alone.');
  else if (t.failure?.code === 'requesterNotAllowed') lines.push('Left alone, because the person who asked for it may no longer clear it.');
    else if (t.failure?.code === 'botRemoved') lines.push('Stopped, because I was removed from the server.');
  else if (t.failure?.code === 'featureOff') lines.push('Stopped, because clearing was turned off in this server.');
  else if (t.state === 'failed') lines.push('Stopped by a problem inside the bot. Use `/clear` to delete the rest.');
  else if (t.state === 'cancelled') lines.push('Cancelled before the end.');
  if (isClean(t) && !isWipe(view.filter)) lines.push('Everything else was left alone.');
  else if (isClean(t)) {
    const left = [
      ...(view.filter.keepPinned ? [inForum ? 'Pinned posts and messages' : 'Pinned messages'] : []),
      ...(t.kind !== 'voice' && !t.includeThreads ? ['Threads'] : []),
    ];
    if (left.length > 0) lines.push(`${left.join(' and ').replace(' and T', ' and t')} were left alone.`);
    else if (t.threadsKept === 0) lines.push(`The ${inForum ? 'forum' : 'channel'} is clean.`);
  }
  return lines.join(' ');
}

/** `until` is when Discord may be asked again, after it refused too much. */
const unchecked = (until?: Millis): string => (until === undefined
  ? 'Discord is not answering, so I could not check your permissions.'
  : 'Discord refused many of my requests, so I am making none for now and could not check your permissions.');
const tryAgain = (until?: Millis): string => (until === undefined ? 'Try again shortly.' : `Try again <t:${Math.ceil(until / 1000)}:R>.`);

export interface About { version: string; sourceUrl: string }
export interface CommandsNeed { servers: MyDataNeeds['servers']; discord: DiscordClient; access: Access; clearing: Clearing; schedules: Schedules; moderation: Moderation; roles: Pick<Roles, 'onChoice'>; levels: Pick<Levels, 'rank' | 'leaderboard' | 'adjustXp'>; settings: Settings; publicUrl: string; log: Log; about: About }

export function registerCommands({ discord, access, clearing, schedules, moderation, roles, levels, settings, servers, publicUrl, log, about }: CommandsNeed): void {
  const textOf = (view: ClearView, actor: Actor): string => clearText(view, (cap, channel) => access.botLacks(actor.guildId, cap, channel));

  const namesIn = (views: ClearView[]): Names => new Map(views.flatMap((view) => view.targets.flatMap((t) => [t.channelId, ...(t.replacementId ? [t.replacementId] : [])].map((id) => [id, t.name] as const))));

  const whoMayCopy = (needsAdministrator: boolean): string => (needsAdministrator ? 'because only an administrator may' : 'because I do not have all the permissions in it');

  /** Why a channel is left out of a clear of several. */
  function whyLeft(actor: Actor, { id, reason }: ClearPreview['excluded'][number]): string {
    switch (reason.code) {
      case 'actorMissing': return `you need ${list(needed(reason.capability, discord.guild(actor.guildId)?.channels.get(id)?.kind))} there`;
      case 'botMissing': return `I need ${list(access.botLacks(actor.guildId, reason.capability, id))} there`;
      case 'unsupportedChannel': return 'I cannot clear this kind of channel';
      case 'channelBusy': return 'it is already being cleared';
      case 'protectedChannel': return 'a Community server needs it. You can clear it in place';
      case 'cannotCopyPermissions': return `it has a permission rule that I may not copy, ${whoMayCopy(reason.needsAdministrator)}. You can clear it in place`;
      default: return 'I could not check it';
    }
  }

  /** `here` is where the person is; another channel is named. */
  function refusalText(error: AccessError | ClearingError, actor: Actor, here: ChannelId, asked: ChannelId = here): string {
    const lacking = (cap: Capability, channel?: ChannelId) => access.botLacks(actor.guildId, cap, channel);
    const channel = ('channelId' in error ? error.channelId : undefined) ?? asked;
    const there = channel === here ? 'this channel' : `<#${channel}>`;
    switch (error.code) {
      case 'actorMissing': return `You need ${list(needed(error.capability, discord.guild(actor.guildId)?.channels.get(channel)?.kind))} in ${there} to clear it. Nothing was deleted.`;
      case 'botMissing': return `I need ${list(lacking(error.capability, error.channelId))} in ${there} to clear it. Nothing was deleted.`;
      case 'notInServer': return 'You are not in this server. Nothing was deleted.';
      // Nothing here acts on a member, so these do not come up.
      case 'actorOutranked': case 'botOutranked': case 'protectedMember': case 'roleNotGrantable': return 'You may not do that. Nothing was deleted.';
      case 'cannotCheck': return `${unchecked(error.until)} Nothing was deleted. ${tryAgain(error.until)}`;
      case 'unsupportedChannel': return 'I can only clear text and announcement channels, forums, and the chat of voice channels. To clear the channel or forum a thread is in, name it with `channel`. Nothing was deleted.';
      case 'nothingToClear': return 'None of these channels can be cleared. To see why, name one alone with `channel`. Nothing was deleted.';
      case 'tooMany': return error.limit === mostUnfinished
        ? `This server already has ${error.limit} clears that have not ended. Use \`/clears\` to see or stop them. Nothing was deleted.`
        : `One clear can have at most ${error.limit} channels. Nothing was deleted.`;
      case 'invalidFilter': return invalidText(error.field);
      case 'recreateWithFilter': return 'Recreating a channel removes everything in it, so leave out `keep-pinned` and the options that choose messages, or use `method: in place`. Nothing was deleted.';
      case 'protectedChannel': return `A Community server needs ${there} for its rules or updates, so it cannot be recreated. Use \`method: in place\` to clear it. Nothing was deleted.`;
      case 'cannotCopyPermissions': return `I cannot recreate ${there}: it has a permission rule that I may not copy, ${whoMayCopy(error.needsAdministrator)}. Use \`method: in place\` to clear it. Nothing was deleted.`;
      case 'channelBusy': return `${channel === here ? 'This channel' : there} is already being cleared. Use \`/clears\` to see how far it is, or to stop it.`;
      case 'previewExpired': return 'This confirmation was already used or is too old. Use `/clear` again.';
      case 'notFound': return 'Only the person who used `/clear` can confirm it.';
      case 'tooLateToCancel': return 'It is too late to cancel this: it has ended, or the old channel is already being deleted.';
      case 'featureOff': return 'Clearing is turned off in this server. Someone with **Manage Server** can turn it on with `/feature`. Nothing was deleted.';
      case 'notWritable': return 'I cannot save anything right now, so nothing was done. Try again shortly; if it stays like this, whoever runs the bot should check its disk.';
    }
  }

  function settingsRefusal(error: AccessError | SettingsError): string {
    switch (error.code) {
      case 'actorMissing': return `You need **${error.capability === 'grantRoles' ? 'Manage Roles' : 'Manage Server'}** to change settings. Nothing was changed.`;
      case 'botMissing': return error.capability === 'grantRoles' ? 'I need **Manage Roles** to give roles. Nothing was changed.' : 'I lack a permission for that. Nothing was changed.';
      case 'actorOutranked':
      case 'botOutranked':
      case 'roleNotGrantable': return 'One of the chosen roles cannot be given. Change the roles on the dashboard (`/settings`). Nothing was changed.';
      case 'invalid': return error.field === 'channelId' || error.field === 'text' ? 'Choose its channel and text on the dashboard first (`/settings`). Nothing was changed.' : 'That cannot be changed. Nothing was changed.';
      case 'notInServer': return 'You are not in this server. Nothing was changed.';
      case 'cannotCheck': return `${unchecked(error.until)} Nothing was changed. ${tryAgain(error.until)}`;
      case 'outdated': return 'Someone else changed this just now. Nothing was changed. Try again if you still want to.';
      case 'notWritable': return 'I cannot save anything right now, so nothing was changed. Try again shortly.';
      default: return 'That cannot be changed. Nothing was changed.';
    }
  }

  async function feature(interaction: InteractionView, actor: Actor, given: ReadonlyMap<string, string | number | boolean>): Promise<void> {
    const name = given.get('feature');
    const state = given.get('state');
    const chosen = switchable.find((one) => one === name);
    if (chosen === undefined || (state !== 'on' && state !== 'off')) return show(interaction, 'Choose both `feature` and `state`. Nothing was changed.');
    const current = settings.read(actor.guildId, chosen);
    // Only the switch changes; what else the feature is set to stays.
    const changed = await settings.change(actor, chosen, { enabled: state === 'on', config: current.config }, current.revision);
    if (!changed.ok) return show(interaction, settingsRefusal(changed.error));
    if (chosen !== 'clearing') return show(interaction, `${switchedNames[chosen]} now ${state} in this server.`);
    await show(interaction, state === 'on'
      ? 'Clearing is now on in this server.'
      : 'Clearing is now off in this server. Clears that were running are being stopped; a channel that is already being replaced is finished.');
  }

  async function preview(interaction: InteractionView, actor: Actor, given: Parameters<typeof readFilter>[0]): Promise<void> {
    const filter = readFilter(given);
    if (typeof filter === 'string') return show(interaction, filter);
    const targets = readTargets(given, interaction.channelId);
    if (typeof targets === 'string') return show(interaction, targets);
    const skipped = given.get(skipOption) === true;
    const made = await clearing.preview(actor, { targets, method: readMethod(given.get(methodOption)), filter }, !skipped);
    if (!made.ok) return show(interaction, refusalText(made.error, actor, interaction.channelId, targets[0]));
    const { id, channels, excluded } = made.value;
    const names: Names = new Map([...channels, ...excluded].map((c) => [c.id, c.name]));
    const why = (left: ClearPreview['excluded'][number]): string => whyLeft(actor, left);
    if (skipped) {
      const started = await begin(interaction, actor, id, channels.length, 'skipped');
      if (started && excluded.length > 0) await interaction.tell(fit([`Not cleared (${excluded.length}):`, ...excluded.map((e) => `- <#${e.id}>: ${why(e)}`)].join('\n'), names));
      return;
    }
    await show(interaction, channels.length === 1 && excluded.length === 0 ? previewText(made.value) : fit(severalPreviewText(made.value, why), names), [
      // Nobody confirms channels that they were not shown.
      { id: `clear:confirm:${id}:${channels.length}`, label: 'Confirm', danger: true, needsFile: 'So this cannot be confirmed. Name fewer channels, or let me attach files.' },
      { id: 'clear:cancel', label: 'Cancel' },
    ]);
  }

  /** Answers whether the clear was started. `expected` is how many channels the preview had. */
  async function begin(interaction: InteractionView, actor: Actor, previewId: EntityId, expected: number, confirmation: Confirmation): Promise<boolean> {
    // The clear can end before "Clearing…" is shown; its report waits so that it stays the last thing said.
    const announced = Promise.withResolvers<void>();
    const report = async (view: ClearView): Promise<boolean> => {
      await announced.promise;
      const text = textOf(view, actor);
      const stop = view.targets.length > 1 ? '\nUse `/clears` to stop it.' : ' Use `/clears` to stop it.';
      const shown = await interaction.update(fit(view.finishedAt === null ? text + stop : text, namesIn([view])));
      // Discord being away for a moment does not end the private reply, unless this was the last chance to use it. "badToken" here is about the reply's own token.
      return shown.ok || (isPassing(shown.error) && shown.error.code !== 'badToken' && view.finishedAt === null);
    };
    try {
      const started = await clearing.start(actor, previewId, confirmation, { channelId: interaction.channelId, report });
      if (started.ok) {
        const { targets } = started.value;
        const dropped = expected - targets.length;
        const which = targets.length > channelsNamed ? `${targets.length} channels` : targets.map((t) => `<#${t.channelId}>`).join(', ');
        await show(interaction, `${started.value.method === 'recreate' ? 'Replacing' : 'Clearing'} ${which}…${dropped > 0 ? ` ${counted(dropped, 'channel')} left alone, because that is no longer possible there.` : ''}`);
      }
      // The message may already show a running clear, so it is left alone.
      else if (started.error.code === 'previewExpired' || started.error.code === 'notFound') await interaction.tell({ text: refusalText(started.error, actor, interaction.channelId) });
      else await show(interaction, refusalText(started.error, actor, interaction.channelId));
      return started.ok;
    } finally {
      announced.resolve();
    }
  }

  const listRefusal = (error: AccessError | ClearingError, actor: Actor, channel: ChannelId): string => {
    if (error.code === 'cannotCheck') return `${unchecked(error.until)} ${tryAgain(error.until)}`;
    if (error.code === 'notWritable') return 'I cannot use my database right now, so clears are paused. Try again shortly.';
    if (error.code === 'notFound') return 'I cannot find this clear, or you may not stop it.';
    return refusalText(error, actor, channel);
  };

  async function clears(interaction: InteractionView, actor: Actor, after?: string): Promise<void> {
    const page = { limit: clearsShown, ...(after === undefined ? {} : { after }) };
    let found = await clearing.list(actor, page);
    // Pages can come back empty when they held only clears this person may not see.
    while (found.ok && found.value.items.length === 0 && found.value.next !== null) found = await clearing.list(actor, { ...page, after: found.value.next });
    if (!found.ok) return show(interaction, listRefusal(found.error, actor, interaction.channelId));
    const { items, next } = found.value;
    if (items.length === 0) return show(interaction, after === undefined ? 'There are no clears you can see.' : 'There are no older clears you can see.');
    const running = items.filter((view) => view.finishedAt === null && view.status !== 'cancelled');
    const lines = items.map((view) => {
      const number = running.indexOf(view) + 1;
      return { start: `${number > 0 ? `**${number}.** ` : ''}<t:${Math.trunc(view.createdAt / 1000)}:R>`, text: textOf(view, actor).split('\n') };
    });
    // Every clear has its line before the details of any, because the end is what a long text loses.
    const details = lines.filter(({ text }) => text.length > 1).map(({ start, text }) => [`\n${start}`, ...text.slice(1)].join('\n'));
    await show(interaction, fit([...lines.map(({ start, text }) => `${start} ${text[0]}`), ...details].join('\n'), namesIn(items)), [
      ...running.map((view, i) => ({ id: `clears:cancel:${view.id}`, label: `Cancel ${i + 1}`, danger: true })),
      { id: 'clears:refresh', label: 'Refresh' },
      ...(next === null ? [] : [{ id: `clears:after:${next}`, label: 'Older' }]),
    ]);
  }

  async function cancel(interaction: InteractionView, actor: Actor, id: EntityId): Promise<void> {
    const cancelled = await clearing.cancel(actor, id);
    if (!cancelled.ok && cancelled.error.code !== 'tooLateToCancel') return void (await interaction.tell({ text: listRefusal(cancelled.error, actor, interaction.channelId) }));
    await clears(interaction, actor);
    if (!cancelled.ok) await interaction.tell({ text: refusalText(cancelled.error, actor, interaction.channelId) });
  }

  /** A press or a pick on a message where members choose roles. The answer is private, and the message stays. */
  async function choose(interaction: InteractionView, { id, messageId, values }: Extract<InteractionView['what'], { kind: 'choice' }>): Promise<void> {
    const picked = id === 'selfrole' ? values : [id.slice('selfrole:'.length)];
    const chosen = await roles.onChoice(interaction.guildId, interaction.userId, messageId, picked);
    const named = (ids: RoleId[]): string => ids.map((role) => `<@&${role}>`).join(', ');
    let text: string;
    if (chosen.ok) {
      const { added, removed } = chosen.value;
      text = [...(added.length > 0 ? [`You now have ${named(added)}.`] : []), ...(removed.length > 0 ? [`You no longer have ${named(removed)}.`] : [])].join(' ') || 'Nothing changed.';
    } else if (chosen.error.code === 'featureOff') text = 'Choosing roles is turned off in this server. Nothing was changed.';
    else if (chosen.error.code === 'cannotGrant') text = `I could not give or take ${named([chosen.error.roleId])}. Someone who manages this server can see why in its log.`;
    else text = 'This message no longer offers that. Nothing was changed.';
    const told = await interaction.tell({ text });
    if (!told.ok) log('warn', 'reply.notShown', { reason: told.error.code });
  }

  async function show(interaction: InteractionView, message: string | OutgoingMessage, choices?: OutgoingMessage['choices']): Promise<void> {
    const shown = await interaction.update({ ...(typeof message === 'string' ? { text: message } : message), ...(choices ? { choices } : {}) });
    if (!shown.ok) log('warn', 'reply.notShown', { reason: shown.error.code });
  }

  const schedule = scheduleCommands({
    discord, access, schedules, show, unchecked, fit, permissionList: list, timeZone: (guild) => settings.read(guild, 'general').config.timeZone,
  });

  const moderate = moderationCommands({ discord, access, moderation, show, moderating: (guild) => settings.read(guild, 'moderation').enabled, unchecked, tryAgain, permissionList: list });

  const myData = myDataCommands({ servers, publicUrl, show });

  const refusedLevels = (error: AccessError | LevelsError): string => {
    if (error.code === 'featureOff') return 'Levels are turned off in this server. Someone with **Manage Server** can turn them on with `/feature`.';
    if (error.code === 'cannotCheck') return `${unchecked(error.until)} ${tryAgain(error.until)}`;
    return 'You cannot see that here.';
  };

  async function rank(interaction: InteractionView, actor: Actor, given: ReadonlyMap<string, string | number | boolean>): Promise<void> {
    const user = (given.get('member') as UserId | undefined) ?? actor.userId;
    const found = await levels.rank(actor, user);
    if (!found.ok) return show(interaction, refusedLevels(found.error));
    const view = found.value;
    if (view === null) return show(interaction, `<@${user}> has no XP yet.`);
    const missing = view.xpForNextLevel - view.xpIntoLevel;
    await show(interaction, `<@${user}> is level ${view.level}, number ${view.rank.toLocaleString('en-US')} on the leaderboard, with ${view.xp.toLocaleString('en-US')} XP.\n${missing.toLocaleString('en-US')} XP to level ${view.level + 1}.`);
  }

  function refusedCorrection(error: AccessError | LevelsError): string {
    switch (error.code) {
      case 'actorMissing': return error.capability === 'grantRoles'
        ? 'This would give a reward role, so you need **Manage Roles**. Nothing was changed.'
        : 'You need **Manage Server**. Nothing was changed.';
      case 'botMissing': return 'This would give a reward role, and I do not have **Manage Roles**. Nothing was changed.';
      case 'notInServer': return 'You are not in this server. Nothing was changed.';
      case 'actorOutranked': return 'The member, or a reward role this would give, ranks equal to or above your highest role. Nothing was changed.';
      case 'botOutranked': return 'A reward role this would give ranks equal to or above mine. Move my role higher first. Nothing was changed.';
      case 'protectedMember': return 'Only the server owner can correct their own XP, and I earn none. Nothing was changed.';
      case 'roleNotGrantable': return 'A reward role this would give is gone or is managed by an integration. Nothing was changed.';
      case 'featureOff': return 'Levels are turned off in this server. Someone with **Manage Server** can turn them on with `/feature`.';
      case 'cannotCheck': return `${unchecked(error.until)} Nothing was changed. ${tryAgain(error.until)}`;
      case 'invalid': return `The ${error.field} ${error.problem}. Nothing was changed.`;
      case 'notWritable': return 'I cannot save anything right now, so nothing was changed. Try again shortly.';
    }
  }

  async function correctXp(interaction: InteractionView, actor: Actor, given: ReadonlyMap<string, string | number | boolean>): Promise<void> {
    const user = given.get('member') as UserId | undefined;
    const change = given.get('change') as number | undefined;
    if (user === undefined || change === undefined) return show(interaction, 'Give the member and the change. Nothing was changed.');
    const corrected = await levels.adjustXp(actor, user, change, String(given.get('reason') ?? '').trim());
    if (!corrected.ok) return show(interaction, refusedCorrection(corrected.error));
    const { before, after, level, rewardsGiven, rewardsKept } = corrected.value;
    const roles = (ids: RoleId[]): string => ids.map((id) => `<@&${id}>`).join(', ');
    const lines = [`<@${user}> now has ${after.toLocaleString('en-US')} XP and is level ${level}. Before: ${before.toLocaleString('en-US')} XP.`];
    if (rewardsGiven.length > 0) lines.push(`Given: ${roles(rewardsGiven)}.`);
    if (rewardsKept.length > 0) lines.push(`Kept, although it is for a higher level: ${roles(rewardsKept)}.`);
    await show(interaction, lines.join('\n'));
  }

  async function leaderboard(interaction: InteractionView, actor: Actor): Promise<void> {
    const found = await levels.leaderboard(actor, { limit: leadersShown });
    if (!found.ok) return show(interaction, refusedLevels(found.error));
    const { items, next } = found.value;
    if (items.length === 0) return show(interaction, 'Nobody has any XP yet.');
    const lines = items.map((one) => `${one.rank}. <@${one.userId}> — level ${one.level}, ${one.xp.toLocaleString('en-US')} XP`);
    if (next !== null) lines.push(`The whole list is on the dashboard: <${publicUrl}/#/servers/${actor.guildId}>`);
    await show(interaction, lines.join('\n'));
  }

  discord.on('interaction', async (interaction) => {
    const actor: Actor = { guildId: interaction.guildId, userId: interaction.userId, via: 'command' };
    const { what } = interaction;
    const command = what.kind === 'command' ? what : null;
    const choice = what.kind === 'choice' ? what.id : '';
    /** What follows `prefix` in the pressed button's ID, or null for another button. */
    const after = (prefix: string): string | null => (choice.startsWith(prefix) ? choice.slice(prefix.length) : null);
    const [previewId, expected] = after('clear:confirm:')?.split(':') ?? [];
    const clearId = after('clears:cancel:') as EntityId | null;
    const older = after('clears:after:');
    try {
      if (what.kind === 'choice' && (choice === 'selfrole' || choice.startsWith('selfrole:'))) return await choose(interaction, what);
      if (await schedule(interaction, actor) || await moderate(interaction, actor) || await myData(interaction, actor)) return;
      if (previewId !== undefined) await begin(interaction, actor, previewId as EntityId, Number(expected), 'confirmed');
      else if (clearId !== null) await cancel(interaction, actor, clearId);
      else if (older !== null) await clears(interaction, actor, older);
      else if (command?.name === 'clear') await preview(interaction, actor, command.options);
      else if (command?.name === 'clears' || choice === 'clears:refresh') await clears(interaction, actor);
      else if (command?.name === 'feature') await feature(interaction, actor, command.options);
      else if (command?.name === 'rank') await rank(interaction, actor, command.options);
      else if (command?.name === 'leaderboard') await leaderboard(interaction, actor);
      else if (command?.name === 'xp') await correctXp(interaction, actor, command.options);
      else if (command?.name === 'settings') await show(interaction, `The settings of this server are on the dashboard: <${publicUrl}/#/servers/${actor.guildId}>`);
      else if (command?.name === 'about') await show(interaction, `Version ${about.version}, free software under the AGPL-3.0 licence.\nSource: <${about.sourceUrl}>`);
      else if (choice === 'clear:cancel') await show(interaction, 'Cancelled. Nothing was deleted.');
      else await interaction.tell({ text: 'I do not know this command. Discord may still be showing one from an older version.' });
    } catch (problem) {
      await interaction.tell({ text: 'Something went wrong inside the bot, and it was written to the log.' });
      throw problem;
    }
  });
}
