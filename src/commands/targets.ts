import { type ChannelId, parseSnowflake } from '../core/index.ts';
import type { CommandOption, InteractionView } from '../discord/index.ts';

const oneOption = 'channel';
const severalOption = 'channels';
export const targetOptions: CommandOption[] = [
  { name: oneOption, kind: 'channel', description: 'The channel, forum or category to clear. Without this, it is the channel you are in.' },
  { name: severalOption, kind: 'text', description: 'Several channels or categories: mention each one, like #general #random.' },
];

/** What was named to be cleared, or the text that explains why it cannot be read. */
export function readTargets(given: Extract<InteractionView['what'], { kind: 'command' }>['options'], here: ChannelId): ChannelId[] | string {
  const one = given.get(oneOption);
  const several = given.get(severalOption);
  if (one === undefined && several === undefined) return [here];
  const targets: ChannelId[] = [];
  if (one !== undefined) {
    const id = parseSnowflake(String(one));
    if (id === null) return 'I do not know this channel. Nothing was deleted.';
    targets.push(id as ChannelId);
  }
  if (several !== undefined) {
    // Mentions can follow each other without a space.
    const words = String(several).replaceAll('>', '> ').split(/[\s,]+/).filter((word) => word !== '');
    const ids = words.map((word) => parseSnowflake(/^(?:<#(\d+)>|(\d+))$/.exec(word)?.slice(1).find(Boolean) ?? ''));
    if (ids.length === 0 || ids.includes(null)) return `I cannot read what was given as \`${severalOption}\`. Mention each channel, like #general #random. Nothing was deleted.`;
    targets.push(...(ids as ChannelId[]));
  }
  return targets;
}
