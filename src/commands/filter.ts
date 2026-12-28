import type { ClearFilter } from '../clearing/index.ts';
import { type Millis, parseSnowflake } from '../core/index.ts';
import type { CommandOption, InteractionView } from '../discord/index.ts';

type Given = Extract<InteractionView['what'], { kind: 'command' }>['options'];

/** What each part of the filter is called in Discord. */
export const optionOf = {
  lastN: 'last', authorId: 'user', authorKind: 'from', before: 'before', after: 'after', keepPinned: 'keep-pinned',
} as const satisfies Record<keyof ClearFilter, string>;

const example = '2026-12-31 or 2026-12-31 18:00';
export const filterOptions: CommandOption[] = [
  { name: optionOf.lastN, kind: 'number', minimum: 1, description: 'Only this many: the newest that match the other options.' },
  { name: optionOf.authorId, kind: 'person', description: 'Only messages from this person or bot. In a forum: only posts they started.' },
  {
    name: optionOf.authorKind, kind: 'text', description: 'Only messages from bots, or only from people. In a forum: only posts they started.',
    choices: [{ name: 'bots, apps and webhooks', value: 'bots' }, { name: 'people', value: 'people' }],
  },
  { name: optionOf.before, kind: 'text', description: `Only what was sent before this moment in UTC: ${example}. No time means 00:00.` },
  { name: optionOf.after, kind: 'text', description: `Only what was sent after this moment in UTC: ${example}. No time means 00:00.` },
  { name: optionOf.keepPinned, kind: 'switch', description: 'Pinned messages and posts stay, and so do threads and posts that have a pinned message.' },
];

/** Reads `2026-12-31` (its first moment) and `2026-12-31 18:00`, in UTC. Null for anything else, also for a day that does not exist. */
export function readMoment(text: string): Millis | null {
  const [, day, time = '00:00'] = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?$/.exec(text.trim()) ?? [];
  const at = new Date(`${day}T${time}:00.000Z`);
  // A day such as 31 February would otherwise be read as one in March.
  return Number.isNaN(at.getTime()) || at.toISOString().slice(0, 16) !== `${day}T${time}` ? null : (at.getTime() as Millis);
}

/** What was typed as a filter, or the text that explains why it cannot be used. */
export function readFilter(given: Given): ClearFilter | string {
  const filter: ClearFilter = { keepPinned: given.get(optionOf.keepPinned) === true };
  const last = given.get(optionOf.lastN);
  if (last !== undefined) filter.lastN = Number(last);
  const user = given.get(optionOf.authorId);
  if (user !== undefined) {
    const id = parseSnowflake(String(user));
    if (id === null) return `I do not know the person given as \`${optionOf.authorId}\`. Nothing was deleted.`;
    filter.authorId = id;
  }
  const kind = given.get(optionOf.authorKind);
  if (kind !== undefined) {
    if (kind !== 'bots' && kind !== 'people') return `\`${optionOf.authorKind}\` can only be bots or people. Nothing was deleted.`;
    filter.authorKind = kind;
  }
  for (const part of ['before', 'after'] as const) {
    const text = given.get(optionOf[part]);
    if (text === undefined) continue;
    const moment = readMoment(String(text));
    if (moment === null) return `I cannot read the date given as \`${optionOf[part]}\`. Write it like ${example}, in UTC. Nothing was deleted.`;
    filter[part] = moment;
  }
  return filter;
}

export function invalidText(field: keyof ClearFilter): string {
  if (field === 'authorKind') return `\`${optionOf.authorId}\` and \`${optionOf.authorKind}\` cannot be used together. Nothing was deleted.`;
  if (field === 'after') return `\`${optionOf.after}\` has to be earlier than \`${optionOf.before}\`. Nothing was deleted.`;
  return `\`${optionOf[field]}\` cannot be used like this. Nothing was deleted.`;
}

/** Such as "the newest 10 messages from people sent after …, except pinned ones". `where` is the channel; a forum has posts. */
export function describe({ lastN, authorId, authorKind, before, after, keepPinned }: ClearFilter, where: string, inForum: boolean): string {
  const one = inForum ? 'post' : 'message';
  const by = inForum ? ' started by' : ' from';
  const moment = (at: Millis): string => `<t:${Math.trunc(at / 1000)}:f>`;
  const what = lastN === undefined ? `every ${one}` : lastN === 1 ? `the newest ${one}` : `the newest ${lastN.toLocaleString('en-US')} ${one}s`;
  const from = authorId === 'erased' ? `${by} someone who has deleted their data` : authorId !== undefined ? `${by} <@${authorId}>` : authorKind === 'bots' ? `${by} bots, apps and webhooks` : authorKind === 'people' ? `${by} people` : '';
  const when = [...(after === undefined ? [] : [`after ${moment(after)}`]), ...(before === undefined ? [] : [`before ${moment(before)}`])];
  const sent = !inForum ? ' sent' : from === '' ? ' started' : '';
  const pinned = !keepPinned ? ', pinned ones included' : lastN === undefined ? ', except pinned ones' : ', not counting pinned ones, which stay';
  return `${what}${from}${when.length === 0 ? '' : `${sent} ${when.join(' and ')}`} in ${where}${pinned}`;
}
