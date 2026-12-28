import { type DiscordPermission, needed } from '../access/index.ts';
import type { ClearFailure, ClearPreview, ClearView, ClearWarning, Method } from '../clearing/index.ts';
import type { CommandOption } from '../discord/index.ts';

type Target = ClearView['targets'][number];
/** The bot's missing permissions, as the reports name them. */
type Lacking = (failure: Extract<ClearFailure, { code: 'forbidden' }>, target: Target) => string;

export const methodOption = 'method';
export const methodOptions: CommandOption[] = [{
  name: methodOption, kind: 'text', description: 'In place keeps the channel. Recreate makes a new empty one and deletes the old: fast, but a new ID.',
  choices: [{ name: 'in place', value: 'inPlace' }, { name: 'recreate', value: 'recreate' }],
}];
export const readMethod = (given: unknown): Method => (given === 'recreate' ? 'recreate' : 'inPlace');

export const faster = 'Many of these messages are older than 14 days. With `method: recreate` this would be much faster, but the channel is replaced by a new one.';
/** In the order they are shown. The last one belongs to clearing in place. */
const warningTexts: Record<ClearWarning, (one: boolean) => string> = {
  newChannelId: (one) => `The new ${one ? 'channel has' : 'channels have'} a new ID, so links and other bots' settings that point to the old ${one ? 'one' : 'ones'} stop working.`,
  webhooksAndInvites: (one) => `Webhooks and invites of the old ${one ? 'channel' : 'channels'} are lost.`,
  pinsLost: () => 'Pinned messages are lost too.',
  followers: () => 'Servers that follow an announcement channel stop getting its messages.',
  systemChannel: (one) => `${one ? 'This' : 'One of these'} is where Discord posts its system messages. Choose a new channel for them in the server settings afterwards.`,
  idleChannel: (one) => `${one ? 'This' : 'One of these'} is the channel for idle voice members. Choose it again in the server settings afterwards.`,
  onboarding: (one) => `${one ? 'This channel is' : 'Some of these channels are'} part of the server's onboarding. Add the new ${one ? 'one' : 'ones'} there afterwards.`,
  onboardingUnknown: () => 'I could not check whether the server\'s onboarding uses this. If it does, set it again afterwards.',
  recreateIsFaster: () => faster,
};

/** Says how many of the bot's messages for choosing roles a clear may take with it. */
export function selfRoleLines(channels: { selfRoleMessages: number }[]): string[] {
  const held = channels.reduce((all, c) => all + c.selfRoleMessages, 0);
  if (held === 0) return [];
  const where = channels.length === 1 ? 'This channel holds' : 'These channels hold';
  return [`${where} ${held} ${held === 1 ? 'message' : 'messages'} where members choose roles. Any that is deleted has to be set up again on the dashboard.`];
}

export function recreatePreview({ channels, warnings }: ClearPreview, total: string): string[] {
  const one = channels.length === 1;
  return [
    `Replace ${one ? `<#${channels[0]?.id}>` : `each of these ${channels.length} channels`} by a new, empty channel?`,
    total,
    `Method: recreate. ${one ? 'A' : 'For each, a'} new channel with the same name, place, settings and permissions is made. Then the old one is deleted, with everything in it.`,
    ...warnings.map((warning) => `- ${warningTexts[warning](one)}`),
    ...selfRoleLines(channels),
    'Also deleted is what is posted before the old channel is gone. **What is deleted cannot be brought back.**',
  ];
}

const and = (channels: string[]): string => channels.map((id) => `<#${id}>`).join(', ').replace(/, ([^,]*)$/, ' and $1');

function whyNot(target: Target, lacking: Lacking): string {
  const { failure } = target;
  switch (failure?.code) {
    case 'forbidden': return `I do not have ${lacking(failure, target)}. Nothing was changed.`;
    case 'rejected': return `Discord refused with code ${failure.discordCode}. Nothing was changed.`;
    case 'channelLimit': return 'The server has as many channels as Discord allows, so there is no room for the new one. Nothing was changed.';
    case 'protectedChannel': return 'A Community server needs this channel. Nothing was changed.';
    case 'expired': return 'It was not done within an hour after it was confirmed. Nothing was changed.';
    case 'requesterNotAllowed': return 'The person who asked for it may no longer do this. Nothing was changed.';
    case 'spareChannelLeft': return `The old channel is unchanged, but I could not remove the new one. Please delete <#${failure.channelId}>.`;
    case 'severalReplacements': return `I found more than one new channel for it: ${and(failure.channelIds)}. Nothing was deleted. Please delete them and try again.`;
    case 'replacementGone': return 'The new channel was deleted before it could take the place. Nothing else was changed.';
    case 'featureOff': return 'Clearing was turned off in this server. Nothing was changed.';
    case 'botRemoved': return 'I was removed from the server. Check whether the channel is still there, and whether there is one whose name starts with `clearing-`.';
    default: return target.state === 'cancelled'
      ? 'Cancelled. Nothing was changed.'
      : 'Stopped by a problem inside the bot. Check whether the channel is still there, and whether there is one whose name starts with `clearing-`.';
  }
}

export function recreateText(view: ClearView, t: Target, lacking: Lacking): string {
  const waiting = view.finishedAt === null;
  if (waiting && t.state === 'pending') return `Waiting for other clears to end: <#${t.channelId}>.`;
  if (waiting && t.state === 'cancelled') return `Cancelling the replacing of <#${t.channelId}>.`;
  if (t.state === 'running') return t.replacementId === null ? `Replacing <#${t.channelId}> by an empty channel.` : `<#${t.replacementId}> is new and empty, and is getting its name.`;
  if (t.replacementId === null) return `Not replaced: <#${t.channelId}>. ${whyNot(t, lacking)}`;
  switch (t.failure?.code) {
    case undefined: return t.state === 'done'
      ? `Replaced: <#${t.replacementId}> is new and empty.`
      : `The old channel is gone, and <#${t.replacementId}> is the new one. A problem inside the bot kept me from finishing: please check its name, **${t.name}**.`;
    case 'replacementGone': return `**${t.name}** was deleted as asked, but the new channel was deleted too.`;
    case 'botRemoved': return `Cleared, but please rename <#${t.replacementId}> to **${t.name}**: I was removed from the server before I could.`;
    default: return `Cleared, but please rename <#${t.replacementId}> to **${t.name}**: Discord did not let me do it.`;
  }
}

/** The line for all channels together, then one for each: at the end all of them, with those that need attention first. */
export function severalRecreated({ targets, ...view }: ClearView, lacking: Lacking): string[] {
  const replaced = targets.filter((t) => t.replacementId !== null && t.state !== 'running').length;
  const each = (shown: Target[]): string[] => shown.map((t) => `- ${recreateText({ targets, ...view }, t, lacking)}`);
  if (view.finishedAt !== null) return [`Replaced ${replaced} of ${targets.length} channels.`, ...each([...targets.filter((t) => t.state !== 'done'), ...targets.filter((t) => t.state === 'done')])];
  return [
    `${view.status === 'cancelled' ? 'Cancelling' : 'Working'}: ${replaced} of ${targets.length} channels replaced so far.`,
    ...each(targets.filter((t) => t.state === 'running' || t.state === 'failed')),
  ];
}

export const permissionsFor = (failure: Extract<ClearFailure, { code: 'forbidden' }>, target: Target, missing: DiscordPermission[]): readonly DiscordPermission[] =>
  (missing.length > 0 ? missing : needed(failure.capability, target.kind));
