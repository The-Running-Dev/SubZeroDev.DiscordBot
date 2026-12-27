import { type Access, type AccessError, needed } from '../access/index.ts';
import { type Actor, type ChannelId, type EntityId, type Millis, newEntityId } from '../core/index.ts';
import type { CommandDefinition, DiscordClient, InteractionView, OutgoingMessage } from '../discord/index.ts';
import type { Repeat, ScheduleError, ScheduleInput, ScheduleView, Schedules } from '../schedules/index.ts';
import { optionOf } from './filter.ts';
import { readTargets } from './targets.ts';
import { selfRoleLines } from './recreate.ts';

const ageOption = 'older-than-days';
const hoursOption = 'every-hours';
const daysOption = 'weekdays';
const timeOption = 'time';

export const scheduleDefinition = (neededPermissions: bigint): CommandDefinition => ({
  name: 'schedule', description: 'Clear channels again and again, at set times.', neededPermissions,
  subcommands: [
    {
      name: 'add', description: 'Set up a repeating clear. Shows what it will do first.',
      options: [
        { name: 'channel', kind: 'channel', description: 'The channel or forum to clear. Without this, it is the channel you are in.' },
        { name: 'channels', kind: 'text', description: 'Several channels: mention each one, like #general #random.' },
        { name: ageOption, kind: 'number', minimum: 1, description: 'Delete only messages older than this many days. Without this, everything goes.' },
        { name: hoursOption, kind: 'number', minimum: 1, description: 'Repeat every so many hours.' },
        { name: daysOption, kind: 'text', description: 'Or repeat on these days, like "mon thu", or "daily". Give the time too.' },
        { name: timeOption, kind: 'text', description: 'The time on those days, like 04:30, in the time zone of this server.' },
        { name: optionOf.keepPinned, kind: 'switch', description: 'Keep pinned messages and posts.' },
      ],
    },
    { name: 'list', description: 'Show the repeating clears.' },
    { name: 'pause', description: 'Pause a repeating clear.' },
    { name: 'resume', description: 'Resume a paused repeating clear.' },
    { name: 'remove', description: 'Remove a repeating clear for good.' },
  ],
});

const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;
type Given = Extract<InteractionView['what'], { kind: 'command' }>['options'];

/** The days in "mon thu", "daily" or "Monday, Thursday", or null if it cannot be read. */
function readDays(text: string): Weekday[] | null {
  const words = text.toLowerCase().split(/[\s,]+/).filter((word) => word !== '');
  if (words.length === 1 && words[0] === 'daily') return [0, 1, 2, 3, 4, 5, 6];
  const full = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const days = words.map((word) => dayNames.findIndex((name, at) => word === name || word === full[at]));
  return days.length === 0 || days.includes(-1) ? null : ([...new Set(days)].sort() as Weekday[]);
}

function readRepeat(given: Given): Repeat | string {
  const hours = given.get(hoursOption);
  const days = given.get(daysOption);
  const time = given.get(timeOption);
  if ((hours === undefined) === (days === undefined && time === undefined)) return `Give either \`${hoursOption}\`, or \`${daysOption}\` with \`${timeOption}\`.`;
  if (hours !== undefined) return { kind: 'everyHours', hours: Number(hours) };
  if (days === undefined) return `Give \`${daysOption}\` with \`${timeOption}\`, like \`daily\`.`;
  if (time === undefined) return `Give the \`${timeOption}\` too, like 04:30.`;
  const read = readDays(String(days));
  if (read === null) return `I cannot read \`${daysOption}\`. Give days like \`mon thu\`, or \`daily\`.`;
  // "4:30" is taken as "04:30".
  return { kind: 'weekly', days: read, time: String(time).trim().padStart(5, '0') };
}

function readInput(given: Given, here: ChannelId): ScheduleInput | string {
  const targets = readTargets(given, here);
  if (typeof targets === 'string') return targets.replace('Nothing was deleted.', 'Nothing was saved.');
  const repeat = readRepeat(given);
  if (typeof repeat === 'string') return repeat;
  const days = given.get(ageOption);
  return {
    targets, repeat, keepPinned: given.get(optionOf.keepPinned) === true,
    what: days === undefined ? { kind: 'wipe' } : { kind: 'olderThan', ageMs: Number(days) * 86_400_000 },
  };
}

const plural = (count: number, one: string): string => (count === 1 ? one : `${count} ${one}s`);

function repeatText(repeat: Repeat, timeZone: string): string {
  if (repeat.kind === 'everyHours') return `every ${plural(repeat.hours, 'hour')}`;
  const days = repeat.days.length === 7 ? 'every day' : `every ${repeat.days.map((d) => dayNames[d].replace(/^./, (c) => c.toUpperCase())).join(', ')}`;
  return `${days} at ${repeat.time} (${timeZone})`;
}

const whatText = ({ what, keepPinned }: ScheduleInput): string => {
  const items = what.kind === 'wipe' ? 'everything' : `messages older than ${plural(Math.round(what.ageMs / 86_400_000), 'day').replace(/^day$/, '1 day')}`;
  return keepPinned ? `${items}, keeping what is pinned` : `${items}, pinned or not`;
};

/** With more channels than this, only their number is said. */
const channelsNamed = 10;
const channelsText = (targets: ChannelId[]): string => (targets.length > channelsNamed ? `${targets.length} channels` : targets.map((id) => `<#${id}>`).join(', '));
/** A preview can be confirmed for this long. */
const previewLasts = 15 * 60_000;

export interface ScheduleCommandNeed {
  discord: Pick<DiscordClient, 'guild' | 'serverTime'>;
  access: Pick<Access, 'botLacks'>;
  schedules: Schedules;
  timeZone(guild: Actor['guildId']): string;
  permissionList(permissions: ReturnType<Access['botLacks']>): string;
  unchecked(until?: Millis): string;
  show(interaction: InteractionView, message: string | OutgoingMessage, choices?: OutgoingMessage['choices']): Promise<void>;
  /** A message that names channels in full also when it is too long and goes into a file. */
  fit(text: string, names: ReadonlyMap<ChannelId, string>): OutgoingMessage;
}

export function scheduleCommands({ discord, access, schedules, timeZone, permissionList, unchecked, show, fit }: ScheduleCommandNeed) {
  const previews = new Map<string, { actor: Actor; input: ScheduleInput; until: Millis }>();

  function refusal(error: AccessError | ScheduleError, actor: Actor, here: ChannelId): string {
    const there = (channel: ChannelId | undefined): string => (channel === undefined || channel === here ? 'this channel' : `<#${channel}>`);
    switch (error.code) {
      case 'actorMissing':
        if (error.capability === 'manageSettings') return 'You need **Manage Server** to set up or change repeating clears. Nothing was changed.';
        return `You need ${permissionList(needed(error.capability, discord.guild(actor.guildId)?.channels.get(error.channelId ?? here)?.kind))} in ${there(error.channelId)} to set up a repeating clear for it. Nothing was changed.`;
      case 'botMissing': return `I need ${permissionList(access.botLacks(actor.guildId, error.capability, error.channelId))} in ${there(error.channelId)} to clear it. Nothing was changed.`;
      case 'notInServer': return 'You are not in this server. Nothing was changed.';
      // Nothing here acts on a member, so these do not come up.
      case 'actorOutranked': case 'botOutranked': case 'protectedMember': case 'roleNotGrantable': return 'You may not do that. Nothing was changed.';
      case 'cannotCheck': return `${unchecked(error.until)} Nothing was changed. Try again shortly.`;
      case 'unsupportedChannel': return `I cannot set up a repeating clear for ${there(error.channelId)}. Name text or announcement channels, forums, voice channels or categories, not threads. Nothing was saved.`;
      case 'invalid': return {
        targets: 'Name between 1 and 100 channels. Nothing was saved.',
        age: `\`${ageOption}\` must be from 1 to 3650. Nothing was saved.`,
        hours: `\`${hoursOption}\` must be at least 1 hour and at most 8760 hours, which is a year. Nothing was saved.`,
        days: `I cannot read \`${daysOption}\`. Give days like \`mon thu\`, or \`daily\`. Nothing was saved.`,
        time: `I cannot read \`${timeOption}\`. Give it from 00:00 to 23:59. Nothing was saved.`,
      }[error.field];
      case 'tooMany': return `This server already has ${error.limit} schedules. Remove one with \`/schedule remove\`. Nothing was saved.`;
      case 'notFound': return 'This schedule is already gone.';
      case 'featureOff': return 'Clearing is turned off in this server. Someone with **Manage Server** can turn it on with `/feature`. Nothing was saved.';
      case 'notWritable': return 'I cannot save anything right now, so nothing was changed. Try again shortly.';
    }
  }

  function stateText(view: ScheduleView): string {
    if (view.holds.includes('featureOff')) return 'held, because clearing is turned off';
    if (view.holds.includes('botRemoved')) return 'held since I was removed from the server. Use `/schedule resume`';
    if (view.holds.includes('byAdmin')) return 'paused';
    return view.nextDueAt === null ? 'not due' : `next <t:${Math.ceil(view.nextDueAt / 1000)}:f>`;
  }

  async function list(interaction: InteractionView, actor: Actor, what: 'list' | 'pause' | 'resume' | 'remove', done = ''): Promise<void> {
    const found = await schedules.list(actor);
    if (!found.ok) return show(interaction, refusal(found.error, actor, interaction.channelId));
    const views = found.value;
    if (views.length === 0) return show(interaction, `${done}There are no repeating clears. Set one up with \`/schedule add\`.`);
    const zone = timeZone(actor.guildId);
    const lines = views.map((view, at) => `**${at + 1}.** ${channelsText(view.targets)}: ${whatText(view)}, ${repeatText(view.repeat, zone)} — ${stateText(view)}`);
    const verb = { list: null, pause: 'Pause', resume: 'Resume', remove: 'Remove' }[what];
    const names = new Map([...(discord.guild(actor.guildId)?.channels ?? [])].map(([id, channel]) => [id, channel.name]));
    await show(interaction, fit(`${done}${lines.join('\n')}`, names), verb === null ? [] : views.map((view, at) => ({ id: `schedule:${what}:${view.id}`, label: `${verb} ${at + 1}`, danger: what === 'remove' })));
  }

  async function add(interaction: InteractionView, actor: Actor, given: Given): Promise<void> {
    const input = readInput(given, interaction.channelId);
    if (typeof input === 'string') return show(interaction, input);
    const preview = await schedules.preview(actor, input);
    if (!preview.ok) return show(interaction, refusal(preview.error, actor, interaction.channelId));
    const now = discord.serverTime();
    for (const [id, waiting] of previews) if (waiting.until <= now) previews.delete(id);
    const id = newEntityId(now);
    previews.set(id, { actor, input, until: (now + previewLasts) as Millis });
    const { warnings, channels } = preview.value;
    const text = [
      `Clear ${channelsText(channels.length > 0 ? channels.map((c) => c.id) : input.targets)} ${repeatText(input.repeat, timeZone(actor.guildId))}?`,
      `Each time this deletes ${whatText(input)}, without asking again. **Deleted messages cannot be brought back.**`,
      input.keepPinned ? 'Pinned messages and posts are kept.' : 'Pinned messages are deleted too.',
      !warnings.includes('threadsDeleted') ? 'Threads and what is in them stay. In a forum, old posts are deleted with all their replies.' : 'Threads and forum posts are deleted too, with all their replies.',
      ...(warnings.includes('laterChannelsIncluded') ? [`${input.targets.filter((id) => discord.guild(actor.guildId)?.channels.get(id)?.kind === 'category').map((id) => `<#${id}>`).join(', ')}: this also covers channels added to it later, private ones included.`] : []),
      ...selfRoleLines(channels),
      'A channel that is being cleared at that moment is left out of that run.',
    ].join('\n');
    const names = new Map([...(discord.guild(actor.guildId)?.channels ?? [])].map(([channelId, channel]) => [channelId, channel.name]));
    await show(interaction, fit(text, names), [{ id: `schedule:confirm:${id}`, label: 'Confirm', danger: true }, { id: 'schedule:cancel', label: 'Cancel' }]);
  }

  async function confirm(interaction: InteractionView, actor: Actor, id: string): Promise<void> {
    const waiting = previews.get(id);
    // Told apart from the preview, which stays for the one who may still confirm it.
    if (waiting && (waiting.actor.userId !== actor.userId || waiting.actor.guildId !== actor.guildId)) return void (await interaction.tell({ text: 'Only the person who used `/schedule add` can confirm it.' }));
    if (!waiting || waiting.until <= discord.serverTime()) return void (await interaction.tell({ text: 'This confirmation was already used or is too old. Use `/schedule add` again.' }));
    previews.delete(id);
    const made = await schedules.create(actor, waiting.input, true);
    if (!made.ok) return show(interaction, refusal(made.error, actor, interaction.channelId));
    await show(interaction, `Saved. ${channelsText(made.value.targets)} will be cleared ${repeatText(made.value.repeat, timeZone(actor.guildId))}, ${stateText(made.value)}. Use \`/schedule list\` to see it.`);
  }

  async function change(interaction: InteractionView, actor: Actor, what: 'pause' | 'resume' | 'remove', id: EntityId): Promise<void> {
    const changed = what === 'remove' ? await schedules.remove(actor, id) : await schedules.setPaused(actor, id, what === 'pause');
    if (!changed.ok) return void (await interaction.tell({ text: refusal(changed.error, actor, interaction.channelId) }));
    await list(interaction, actor, what, `${{ pause: 'Paused.', resume: 'Resumed.', remove: 'Removed.' }[what]}\n`);
  }

  /** Answers whether the interaction was about schedules. */
  return async function handle(interaction: InteractionView, actor: Actor): Promise<boolean> {
    const { what } = interaction;
    if (what.kind === 'command') {
      const [name, sub] = what.name.split(' ');
      if (name !== 'schedule') return false;
      if (sub === 'add') await add(interaction, actor, what.options);
      else if (sub === 'list' || sub === 'pause' || sub === 'resume' || sub === 'remove') await list(interaction, actor, sub);
      else return false;
      return true;
    }
    const [name, action, id] = what.id.split(':');
    if (name !== 'schedule') return false;
    if (action === 'cancel') await show(interaction, 'Cancelled. Nothing was saved.');
    else if (action === 'confirm') await confirm(interaction, actor, id ?? '');
    else if ((action === 'pause' || action === 'resume' || action === 'remove') && id !== undefined) await change(interaction, actor, action, id as EntityId);
    else return false;
    return true;
  };
}
