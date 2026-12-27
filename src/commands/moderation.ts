import { type Access, type AccessError, banMembers, kickMembers, manageChannels, needed, timeoutMembers } from '../access/index.ts';
import type { Actor, ChannelId, EntityId, GuildId, Millis, UserId } from '../core/index.ts';
import type { CommandDefinition, DiscordClient, DiscordError, InteractionView, OutgoingMessage } from '../discord/index.ts';
import { type ActionView, durationText, longestReason, longestSlowModeSeconds, type Moderation, type ModerationError } from '../moderation/index.ts';

const member = { name: 'member', kind: 'person', description: 'Who' } as const;
const reason = { name: 'reason', kind: 'text', description: `Why, for the log and Discord's audit log. At most ${longestReason} characters.` } as const;

/** How much of the history one reply shows at most. */
const historyShown = 8;
/** The longest text Discord shows in one message. */
const longestReply = 2000;

export const moderationDefinitions: CommandDefinition[] = [
  { name: 'warn', description: 'Warn a member, and keep it in their history.', neededPermissions: timeoutMembers, options: [member, reason] },
  // Discord cannot show a command to those with any one of several permissions, so everyone sees it and the bot decides.
  {
    name: 'history', description: 'See warnings and actions, and void a warning given by mistake.', neededPermissions: null,
    options: [{ ...member, description: 'Whose history. Without this, everyone\'s.' }],
  },
  {
    name: 'timeout', description: 'Stop a member from writing and speaking for a while.', neededPermissions: timeoutMembers,
    options: [member, { name: 'duration', kind: 'text', description: 'How long, like 10m, 2h or 7d. At most 28 days.' }, reason],
  },
  { name: 'untimeout', description: 'End the timeout of a member.', neededPermissions: timeoutMembers, options: [member, reason] },
  { name: 'kick', description: 'Remove a member from the server. They can join again.', neededPermissions: kickMembers, options: [member, reason] },
  {
    name: 'ban', description: 'Ban someone, for good or for a set time.', neededPermissions: banMembers,
    options: [member, { name: 'duration', kind: 'text', description: 'How long, like 30m or 7d. 1 minute to 5 years. Without this, for good.' }, reason],
  },
  {
    name: 'slowmode', description: 'Limit how often each member can write in a channel.', neededPermissions: manageChannels,
    options: [
      { name: 'seconds', kind: 'number', minimum: 0, description: 'Seconds between two messages of one member. 0 turns it off.' },
      { name: 'channel', kind: 'channel', slowable: true, description: 'Which channel. Without this, it is the channel you are in.' },
    ],
  },
];

const units: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
/** The milliseconds in "10m", "2h 30m" or "7 d", or NaN when it cannot be read. */
export function readDuration(text: string): number {
  if (!/^\s*(\d+\s*[dhms]\s*)+$/i.test(text)) return Number.NaN;
  return [...text.matchAll(/(\d+)\s*([dhms])/gi)].reduce((all, [, count, unit]) => all + Number(count) * (units[String(unit).toLowerCase()] ?? 0), 0);
}

/** Why Discord did not do what was asked. */
function causeText(cause: DiscordError): string {
  switch (cause.code) {
    case 'forbidden': return 'Discord would not let me';
    case 'notFound': return 'it is no longer there';
    case 'tooBusy': return 'I am too busy right now';
    case 'refusalsPaused': return 'Discord refused many of my requests, so I am making none for now';
    case 'unavailable': return 'Discord is not answering';
    default: return 'Discord refused the request';
  }
}

export interface ModerationCommandParts {
  discord: Pick<DiscordClient, 'guild'>; access: Pick<Access, 'botLacks' | 'check'>; moderation: Moderation;
  show(interaction: InteractionView, message: string | OutgoingMessage, choices?: OutgoingMessage['choices']): Promise<void>;
  /** Whether moderation is turned on in the server. */
  moderating(guild: GuildId): boolean;
  unchecked(until?: Millis): string; tryAgain(until?: Millis): string;
  permissionList(permissions: ReturnType<typeof needed>): string;
}

const kinds: Record<ActionView['kind'], string> = { warn: 'Warning', timeout: 'Timeout', untimeout: 'Timeout ended', kick: 'Kick', ban: 'Ban', unban: 'Unban' };
const states: Record<ActionView['state'], string> = {
  applied: 'done', failed: 'failed', uncertain: 'may not have happened', requested: 'being done', due: 'waiting', withdrawn: 'withdrawn',
};
const erased = 'someone whose data was erased';
const moment = (at: Millis): string => `<t:${Math.trunc(at / 1000)}:f>`;

function recordText(record: ActionView): string {
  // Nobody has decided about one that waits, or that was withdrawn without being dismissed.
  const undecided = record.causedBy !== null && (record.state === 'due' || record.state === 'withdrawn');
  const by = record.actor !== null ? `by <@${record.actor}>` : record.automatic ? 'by me, automatically' : undecided ? 'for too many warnings' : `by ${erased}`;
  const state = record.voided ? `voided by ${record.voided.by === null ? erased : `<@${record.voided.by}>`} ${moment(record.voided.at)}, no longer counts`
    : record.kind === 'warn' && record.state === 'applied' ? 'active' : states[record.state];
  const lasting = record.durationMs === null ? '' : ` for ${durationText(record.durationMs)}`;
  const why = record.reason.replace(/\s+/g, ' ').trim();
  return `${moment(record.at)} ${kinds[record.kind]}${lasting} of <@${record.member}> ${by} (${state})${why === '' ? '' : `: ${why}`}`;
}

/**
 * The records from the newest that one message can show whole, so that nobody voids what they could not read.
 * Each is measured as if it were voided, which keeps a page the same after a warning on it is voided.
 */
function onePage(items: ActionView[]): ActionView[] {
  let length = 0;
  const after = items.findIndex((one) => {
    const longest = one.kind === 'warn' && !one.voided ? { ...one, voided: { by: one.member, at: one.at } } : one;
    length += `**${historyShown}.** ${recordText(longest)}\n`.length;
    return length > longestReply;
  });
  return after < 0 ? items : items.slice(0, Math.max(after, 1));
}

/** What a warning's punishment came to, for the person who warned. */
function punishmentText(punishment: ActionView, target: string): string {
  const what = `${kinds[punishment.kind].toLowerCase()}${punishment.durationMs === null ? '' : ` for ${durationText(punishment.durationMs)}`}`;
  switch (punishment.state) {
    case 'due': return `A ${what} is now waiting: someone who may give it can apply or dismiss it from \`/history\`.`;
    case 'applied': return `That called for a ${what}, and it was done.`;
    case 'uncertain': return `That called for a ${what}. Discord did not answer, so look whether ${target} got it.`;
    default: return `That called for a ${what}, but it was not done. The log says more.`;
  }
}

/** Answers whether the command or button was one of these. */
export function moderationCommands({ discord, access, moderation, show, moderating, unchecked, tryAgain, permissionList }: ModerationCommandParts) {
  /** `target` is the member or channel, as a mention. */
  function refusal(error: AccessError | ModerationError, actor: Actor, target: string, channel?: ChannelId): string {
    const there = channel === undefined ? '' : ` in <#${channel}>`;
    switch (error.code) {
      case 'actorMissing': return `You need ${permissionList(needed(error.capability, channel === undefined ? undefined : discord.guild(actor.guildId)?.channels.get(channel)?.kind))}${there}. Nothing was done.`;
      case 'botMissing': return `I need ${permissionList(access.botLacks(actor.guildId, error.capability, channel))}${there}. Nothing was done.`;
      case 'notInServer': return 'You are not in this server. Nothing was done.';
      case 'cannotCheck': return `${unchecked(error.until)} Nothing was done. ${tryAgain(error.until)}`;
      case 'protectedMember': return 'This cannot be used on the server owner, on me or on yourself. Nothing was done.';
      case 'roleNotGrantable': return 'That role cannot be given. Nothing was done.';
      case 'actorOutranked': return `${target} ranks equal to or above you. Nothing was done.`;
      case 'botOutranked': return `${target} ranks equal to or above me, so I cannot do that until my role is moved higher. Nothing was done.`;
      case 'featureOff': return 'Moderation is turned off in this server. Someone with **Manage Server** can turn it on with `/feature`. Nothing was done.';
      case 'invalidDuration': return channel === undefined
        ? 'Give a `duration` up to 28 days, like `10m`, `2h` or `7d`. Nothing was done.'
        : `Slow mode takes 0 to ${longestSlowModeSeconds.toLocaleString('en-US')} seconds; 0 turns it off. Nothing was changed.`;
      case 'reasonTooLong': return `A reason can have at most ${longestReason} characters. Nothing was done.`;
      case 'notTimedOut': return `${target} has no timeout. Nothing was done.`;
      case 'alreadyBanned': return `${target} is already banned, and not by me, so a ban of mine could later lift that one. Nothing was changed. Lift it in Discord first.`;
      case 'notWarning': return 'Only a warning can be voided. Nothing was changed.';
      case 'notDue': return 'No such punishment is waiting in this server. Nothing was done.';
      case 'unsupportedChannel': return 'Slow mode can be set on text, voice, stage, forum and media channels. Nothing was changed.';
      case 'notFound': return `${target} is not in this server. Nothing was done.`;
      case 'notApplied': return error.cause.code === 'unavailable' && error.cause.mayHaveHappened
        ? `Discord did not answer, so this may or may not have been done to ${target}. I will not try again by myself; look before you repeat it.`
        : error.cause.code === 'forbidden'
          ? `Discord would not let me do that to ${target}. Nothing was changed.`
          : `That was not done to ${target}: ${causeText(error.cause)}. Nothing was changed.${
            error.cause.code === 'refusalsPaused' ? ` ${tryAgain(error.cause.until)}` : error.cause.code === 'tooBusy' ? ` ${tryAgain()}` : ''}`;
      case 'notWritable': return 'I cannot save anything right now, so nothing was done. Try again shortly.';
    }
  }

  async function history(interaction: InteractionView, actor: Actor, who: UserId | null, after?: string): Promise<void> {
    const found = await moderation.history(actor, who === null ? {} : { member: who }, { limit: historyShown, ...(after === undefined ? {} : { after }) });
    if (!found.ok) {
      return show(interaction, found.error.code === 'actorMissing'
        ? 'You need one of **Timeout Members**, **Kick Members**, **Ban Members** or **Manage Server** to see the history.'
        : refusal(found.error, actor, who === null ? '' : `<@${who}>`));
    }
    const items = onePage(found.value.items);
    const next = items.length < found.value.items.length ? items.at(-1)?.id ?? null : found.value.next;
    if (items.length === 0) {
      return show(interaction, after !== undefined ? 'There is nothing older.' : who === null ? 'Nothing is recorded in this server yet.' : `Nothing is recorded about <@${who}>.`);
    }
    const mayVoid = moderating(actor.guildId) && (await access.check(actor, 'warn')).ok;
    const voidable = mayVoid ? items.filter((one) => one.kind === 'warn' && !one.voided) : [];
    // Buttons are offered only for what the person may give.
    const waiting: ActionView[] = [];
    for (const one of items) {
      if (one.state === 'due' && moderating(actor.guildId) && (await access.check(actor, one.kind as 'timeout' | 'kick' | 'ban')).ok) waiting.push(one);
    }
    const numbered = [...voidable, ...waiting];
    const lines = items.map((one) => {
      const number = numbered.indexOf(one) + 1;
      return `${number > 0 ? `**${number}.** ` : ''}${recordText(one)}`;
    });
    await show(interaction, lines.join('\n'), [
      ...voidable.map((one, i) => ({ id: `history:void:${one.id}:${who ?? ''}:${after ?? ''}`, label: `Void ${i + 1}`, danger: true })),
      ...waiting.flatMap((one, i) => [
        { id: `history:apply:${one.id}:${who ?? ''}:${after ?? ''}`, label: `Apply ${voidable.length + i + 1}`, danger: true },
        { id: `history:dismiss:${one.id}:${who ?? ''}:${after ?? ''}`, label: `Dismiss ${voidable.length + i + 1}` },
      ]),
      { id: `history:refresh:${who ?? ''}`, label: 'Refresh' },
      ...(next === null ? [] : [{ id: `history:after:${who ?? ''}:${next}`, label: 'Older' }]),
    ]);
  }

  async function pressed(interaction: InteractionView, actor: Actor, button: string): Promise<void> {
    const [, verb, first = '', second = '', third = ''] = button.split(':');
    if (verb === 'after') return history(interaction, actor, (first || null) as UserId | null, second);
    if (verb === 'refresh') return history(interaction, actor, (first || null) as UserId | null);
    const id = first as EntityId;
    const done = verb === 'apply' ? await moderation.applyDue(actor, id)
      : verb === 'dismiss' ? await moderation.dismissDue(actor, id) : await moderation.voidWarning(actor, id);
    // The page the button was on.
    if (done.ok) return history(interaction, actor, (second || null) as UserId | null, third || undefined);
    await interaction.tell({
      text: verb === 'void' && done.error.code === 'notFound' ? 'I cannot find that warning in this server. Nothing was changed.' : refusal(done.error, actor, 'That member'),
    });
  }

  return async (interaction: InteractionView, actor: Actor): Promise<boolean> => {
    const { what } = interaction;
    if (what.kind === 'choice' && what.id.startsWith('history:')) {
      await pressed(interaction, actor, what.id);
      return true;
    }
    if (what.kind !== 'command' || !moderationDefinitions.some((one) => one.name === what.name)) return false;
    const given = what.options;

    if (what.name === 'slowmode') {
      const seconds = given.get('seconds');
      const channel = (given.get('channel') ?? interaction.channelId) as ChannelId;
      if (seconds === undefined) {
        await show(interaction, 'Give `seconds`; 0 turns slow mode off. Nothing was changed.');
        return true;
      }
      const set = await moderation.setSlowMode(actor, channel, Number(seconds));
      await show(interaction, !set.ok ? refusal(set.error, actor, `<#${channel}>`, channel)
        : `Slow mode in <#${channel}> is now ${set.value.seconds === 0 ? 'off' : durationText(set.value.seconds * 1000)}.`);
      return true;
    }

    const who = given.get('member') as UserId | undefined;
    if (what.name === 'history') {
      await history(interaction, actor, who ?? null);
      return true;
    }
    if (who === undefined) {
      await show(interaction, 'Choose a `member`. Nothing was done.');
      return true;
    }
    const why = String(given.get('reason') ?? '').trim();
    const target = `<@${who}>`;
    if (what.name === 'warn') {
      const warned = await moderation.warn(actor, who, why);
      await show(interaction, !warned.ok ? refusal(warned.error, actor, target)
        : `Warned ${target}. They now have ${warned.value.activeWarnings} active warning${warned.value.activeWarnings === 1 ? '' : 's'}.${
          warned.value.punishment === null ? '' : ` ${punishmentText(warned.value.punishment, target)}`}`);
      return true;
    }
    if (what.name === 'ban') {
      const duration = given.get('duration');
      const banned = await moderation.ban(actor, who, duration === undefined ? null : readDuration(String(duration)), why);
      if (!banned.ok) {
        await show(interaction, banned.error.code === 'invalidDuration'
          ? 'Give a `duration` from 1 minute to 5 years (1826 days), like `30m` or `7d`, or none to ban for good. Nothing was done.'
          : refusal(banned.error, actor, target));
        return true;
      }
      const { standing, durationMs, at } = banned.value;
      const until = durationMs === null ? null : moment((at + durationMs) as Millis);
      await show(interaction, standing
        ? `${target} was already banned by me. ${until === null ? 'The ban is now permanent.' : `I will now lift it ${until}.`} Discord's ban list still shows the first reason and end.`
        : until === null ? `Banned ${target} for good.` : `Banned ${target} for ${durationText(durationMs ?? 0)}. I will lift the ban ${until}.`);
      return true;
    }
    const done = what.name === 'timeout' ? await moderation.timeout(actor, who, readDuration(String(given.get('duration') ?? '')), why)
      : what.name === 'untimeout' ? await moderation.removeTimeout(actor, who, why)
        : await moderation.kick(actor, who, why);
    await show(interaction, !done.ok ? refusal(done.error, actor, target)
      : done.value.kind === 'timeout' ? `Timed out ${target} for ${durationText(done.value.durationMs ?? 0)}.`
        : done.value.kind === 'untimeout' ? `Ended the timeout of ${target}.` : `Kicked ${target}.`);
    return true;
  };
}
