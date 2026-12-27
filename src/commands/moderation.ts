import { type Access, type AccessError, kickMembers, manageChannels, needed, timeoutMembers } from '../access/index.ts';
import type { Actor, ChannelId, Millis, UserId } from '../core/index.ts';
import type { CommandDefinition, DiscordClient, DiscordError, InteractionView } from '../discord/index.ts';
import { durationText, longestReason, longestSlowModeSeconds, type Moderation, type ModerationError } from '../moderation/index.ts';

const member = { name: 'member', kind: 'person', description: 'Who' } as const;
const reason = { name: 'reason', kind: 'text', description: `Why, for the log and Discord's audit log. At most ${longestReason} characters.` } as const;

export const moderationDefinitions: CommandDefinition[] = [
  {
    name: 'timeout', description: 'Stop a member from writing and speaking for a while.', neededPermissions: timeoutMembers,
    options: [member, { name: 'duration', kind: 'text', description: 'How long, like 10m, 2h or 7d. At most 28 days.' }, reason],
  },
  { name: 'untimeout', description: 'End the timeout of a member.', neededPermissions: timeoutMembers, options: [member, reason] },
  { name: 'kick', description: 'Remove a member from the server. They can join again.', neededPermissions: kickMembers, options: [member, reason] },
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
  discord: Pick<DiscordClient, 'guild'>; access: Pick<Access, 'botLacks'>; moderation: Moderation;
  show(interaction: InteractionView, text: string): Promise<void>;
  unchecked(until?: Millis): string; tryAgain(until?: Millis): string;
  permissionList(permissions: ReturnType<typeof needed>): string;
}

/** Answers whether the command was one of these. */
export function moderationCommands({ discord, access, moderation, show, unchecked, tryAgain, permissionList }: ModerationCommandParts) {
  /** `target` is the member or channel, as a mention. */
  function refusal(error: AccessError | ModerationError, actor: Actor, target: string, channel?: ChannelId): string {
    const there = channel === undefined ? '' : ` in <#${channel}>`;
    switch (error.code) {
      case 'actorMissing': return `You need ${permissionList(needed(error.capability, channel === undefined ? undefined : discord.guild(actor.guildId)?.channels.get(channel)?.kind))}${there}. Nothing was done.`;
      case 'botMissing': return `I need ${permissionList(access.botLacks(actor.guildId, error.capability, channel))}${there}. Nothing was done.`;
      case 'notInServer': return 'You are not in this server. Nothing was done.';
      case 'cannotCheck': return `${unchecked(error.until)} Nothing was done. ${tryAgain(error.until)}`;
      case 'protectedMember': return 'This cannot be used on the server owner, on me or on yourself. Nothing was done.';
      case 'actorOutranked': return `${target} ranks equal to or above you. Nothing was done.`;
      case 'botOutranked': return `${target} ranks equal to or above me, so I cannot do that until my role is moved higher. Nothing was done.`;
      case 'featureOff': return 'Moderation is turned off in this server. Someone with **Manage Server** can turn it on with `/feature`. Nothing was done.';
      case 'invalidDuration': return channel === undefined
        ? 'Give a `duration` up to 28 days, like `10m`, `2h` or `7d`. Nothing was done.'
        : `Slow mode takes 0 to ${longestSlowModeSeconds.toLocaleString('en-US')} seconds; 0 turns it off. Nothing was changed.`;
      case 'reasonTooLong': return `A reason can have at most ${longestReason} characters. Nothing was done.`;
      case 'notTimedOut': return `${target} has no timeout. Nothing was done.`;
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

  return async (interaction: InteractionView, actor: Actor): Promise<boolean> => {
    const { what } = interaction;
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
    if (who === undefined) {
      await show(interaction, 'Choose a `member`. Nothing was done.');
      return true;
    }
    const why = String(given.get('reason') ?? '').trim();
    const done = what.name === 'timeout' ? await moderation.timeout(actor, who, readDuration(String(given.get('duration') ?? '')), why)
      : what.name === 'untimeout' ? await moderation.removeTimeout(actor, who, why)
        : await moderation.kick(actor, who, why);
    const target = `<@${who}>`;
    await show(interaction, !done.ok ? refusal(done.error, actor, target)
      : done.value.kind === 'timeout' ? `Timed out ${target} for ${durationText(done.value.durationMs ?? 0)}.`
        : done.value.kind === 'untimeout' ? `Ended the timeout of ${target}.` : `Kicked ${target}.`);
    return true;
  };
}
