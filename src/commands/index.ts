import { type Access, type AccessError, type Capability, type DiscordPermission, manageMessages, needed } from '../access/index.ts';
import { type Clearing, type ClearingError, type ClearPreview, type ClearView, isWipe, type RoughCount } from '../clearing/index.ts';
import { type Actor, type ChannelId, type EntityId, type Log, parseSnowflake } from '../core/index.ts';
import type { CommandDefinition, DiscordClient, InteractionView } from '../discord/index.ts';
import { describe, filterOptions, invalidText, readFilter } from './filter.ts';

const channelOption = 'channel';
export const definitions: CommandDefinition[] = [
  {
    name: 'clear', description: 'Delete all messages in this channel, or only some. Shows what will happen first.', neededPermissions: manageMessages,
    options: [{ name: channelOption, kind: 'channel', description: 'The channel or forum to clear. Without this, it is the channel you are in.' }, ...filterOptions],
  },
  { name: 'clears', description: 'Show running and past clears, and stop a running one.', neededPermissions: manageMessages },
  { name: 'about', description: 'Show the version of this bot, its licence and where its source is.', neededPermissions: null },
];

/** As many as surely fit in one message. */
const clearsShown = 8;

const permissionNames: Record<DiscordPermission, string> = {
  manageServer: 'Manage Server', manageMessages: 'Manage Messages', viewChannel: 'View Channel', readMessageHistory: 'Read Message History',
  manageThreads: 'Manage Threads', connect: 'Connect',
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
    'Anything posted after you confirm stays. **Deleted messages cannot be brought back.**',
  ].join('\n');
}

type Lacks = (cap: Capability, channel: ChannelId) => DiscordPermission[];

function clearText(view: ClearView, lacks: Lacks): string {
  return view.targets.map((t) => {
    const inForum = t.kind === 'forum';
    const items = inForum
      ? `${posts(t.threadsDeleted)}${t.deleted > 0 ? ` and ${messages(t.deleted)} in posts that stay` : ''}`
      : `${messages(t.deleted)}${t.threadsDeleted > 0 ? ` and ${counted(t.threadsDeleted, 'thread')}` : ''}`;
    const count = `${t.countIsMinimum ? 'at least ' : ''}${items}`;
    if (view.finishedAt === null) return `${t.state === 'cancelled' ? 'Cancelling the clear of' : 'Clearing'} <#${t.channelId}>: ${count} deleted so far.`;
    const lines = [`Deleted ${count} from <#${t.channelId}>.`];
    if (t.threadsKept > 0) {
      const unknown = inForum && view.filter.authorKind !== undefined ? ', or because the first message is gone' : '';
      lines.push(`${(inForum ? posts : (n: number) => counted(n, 'thread'))(t.threadsKept)} kept, for something newer${view.filter.keepPinned ? ' or pinned' : ''}${unknown}.`);
    }
    if (t.undeletable > 0) lines.push(`${messages(t.undeletable)} could not be deleted.`);
    if (t.failure?.code === 'forbidden') {
      // What the bot remembers can be a moment behind Discord; then it names all that clearing needs.
      const missing = lacks(t.failure.capability, t.channelId);
      lines.push(`Stopped: I no longer have ${list(missing.length > 0 ? missing : needed(t.failure.capability, t.kind))} there.`);
    } else if (t.failure?.code === 'rejected') lines.push(`Stopped: Discord refused with code ${t.failure.discordCode}.`);
    else if (t.state === 'failed') lines.push('Stopped by a problem inside the bot. Use `/clear` to delete the rest.');
    if (t.state === 'cancelled') lines.push('Cancelled before the end.');
    if (view.clean && !isWipe(view.filter)) lines.push('Everything else was left alone.');
    else if (view.clean) {
      const left = [
        ...(view.filter.keepPinned ? [inForum ? 'Pinned posts and messages' : 'Pinned messages'] : []),
        ...(t.kind !== 'voice' && !t.includeThreads ? ['Threads'] : []),
      ];
      if (left.length > 0) lines.push(`${left.join(' and ').replace(' and T', ' and t')} were left alone.`);
      else if (t.threadsKept === 0) lines.push(`The ${inForum ? 'forum' : 'channel'} is clean.`);
    }
    return lines.join(' ');
  }).join('\n');
}

export interface About { version: string; sourceUrl: string }
export interface CommandsNeed { discord: DiscordClient; access: Access; clearing: Clearing; log: Log; about: About }

export function registerCommands({ discord, access, clearing, log, about }: CommandsNeed): void {
  const textOf = (view: ClearView, actor: Actor): string => clearText(view, (cap, channel) => access.botLacks(actor.guildId, cap, channel));

  /** `here` is where the person is; another channel is named. */
  function refusalText(error: AccessError | ClearingError, actor: Actor, here: ChannelId, asked: ChannelId = here): string {
    const lacking = (cap: Capability, channel?: ChannelId) => access.botLacks(actor.guildId, cap, channel);
    const channel = ('channelId' in error ? error.channelId : undefined) ?? asked;
    const there = channel === here ? 'this channel' : `<#${channel}>`;
    switch (error.code) {
      case 'actorMissing': return `You need ${list(needed(error.capability, discord.guild(actor.guildId)?.channels.get(channel)?.kind))} in ${there} to clear it. Nothing was deleted.`;
      case 'botMissing': return `I need ${list(lacking(error.capability, error.channelId))} in ${there} to clear it. Nothing was deleted.`;
      case 'notInServer': return 'You are not in this server. Nothing was deleted.';
      case 'cannotCheck': return 'Discord is not answering, so I could not check your permissions. Nothing was deleted. Try again shortly.';
      case 'unsupportedChannel': return 'I can only clear text and announcement channels, forums, and the chat of voice channels. To clear the channel or forum a thread is in, name it with `channel`. Nothing was deleted.';
      case 'invalidFilter': return invalidText(error.field);
      case 'channelBusy': return `${channel === here ? 'This channel' : there} is already being cleared. Use \`/clears\` to see how far it is, or to stop it.`;
      case 'previewExpired': return 'This confirmation was already used or is too old. Use `/clear` again.';
      case 'notFound': return 'Only the person who used `/clear` can confirm it.';
      case 'tooLateToCancel': return 'This clear has already ended.';
      case 'notWritable': return 'I cannot save anything right now, so nothing was done. Try again shortly; if it stays like this, whoever runs the bot should check its disk.';
    }
  }

  async function preview(interaction: InteractionView, actor: Actor, given: Parameters<typeof readFilter>[0]): Promise<void> {
    const filter = readFilter(given);
    if (typeof filter === 'string') return show(interaction, filter);
    const named = given.get(channelOption);
    const channel = named === undefined ? interaction.channelId : (parseSnowflake(String(named)) as ChannelId | null);
    if (channel === null) return show(interaction, 'I do not know this channel. Nothing was deleted.');
    const made = await clearing.preview(actor, { targets: [channel], method: 'inPlace', filter }, true);
    if (!made.ok) return show(interaction, refusalText(made.error, actor, interaction.channelId, channel));
    await show(interaction, previewText(made.value), [
      { id: `clear:confirm:${made.value.id}`, label: 'Confirm', danger: true },
      { id: 'clear:cancel', label: 'Cancel' },
    ]);
  }

  async function confirm(interaction: InteractionView, actor: Actor, previewId: EntityId): Promise<void> {
    // The clear can end before "Clearing…" is shown; its report waits so that it stays the last thing said.
    const announced = Promise.withResolvers<void>();
    const report = async (view: ClearView): Promise<boolean> => {
      await announced.promise;
      const text = view.finishedAt === null ? `${textOf(view, actor)} Use \`/clears\` to stop it.` : textOf(view, actor);
      const shown = await interaction.update({ text });
      // Discord being away for a moment does not end the private reply, unless this was the last chance to use it.
      return shown.ok || (shown.error.code === 'unavailable' && view.finishedAt === null);
    };
    try {
      const started = await clearing.start(actor, previewId, 'confirmed', { channelId: interaction.channelId, report });
      if (started.ok) await show(interaction, `Clearing ${started.value.targets.map((t) => `<#${t.channelId}>`).join(', ')}…`);
      // The message may already show a running clear, so it is left alone.
      else if (started.error.code === 'previewExpired' || started.error.code === 'notFound') await interaction.tell({ text: refusalText(started.error, actor, interaction.channelId) });
      else await show(interaction, refusalText(started.error, actor, interaction.channelId));
    } finally {
      announced.resolve();
    }
  }

  const listRefusal = (error: AccessError | ClearingError, actor: Actor, channel: ChannelId): string => {
    if (error.code === 'cannotCheck') return 'Discord is not answering, so I could not check your permissions. Try again shortly.';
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
      return `${number > 0 ? `**${number}.** ` : ''}<t:${Math.trunc(view.createdAt / 1000)}:R> ${textOf(view, actor)}`;
    });
    await show(interaction, lines.join('\n'), [
      ...running.map((view, i) => ({ id: `clears:cancel:${view.id}`, label: `Cancel ${i + 1}`, danger: true })),
      { id: 'clears:refresh', label: 'Refresh' },
      ...(next === null ? [] : [{ id: `clears:after:${next}`, label: 'Older' }]),
    ]);
  }

  async function cancel(interaction: InteractionView, actor: Actor, id: EntityId): Promise<void> {
    const cancelled = await clearing.cancel(actor, id);
    if (!cancelled.ok && cancelled.error.code !== 'tooLateToCancel') return void (await interaction.tell({ text: listRefusal(cancelled.error, actor, interaction.channelId) }));
    await clears(interaction, actor);
  }

  async function show(interaction: InteractionView, text: string, choices?: { id: string; label: string; danger?: boolean }[]): Promise<void> {
    const shown = await interaction.update({ text, ...(choices ? { choices } : {}) });
    if (!shown.ok) log('warn', 'reply.notShown', { reason: shown.error.code });
  }

  discord.on('interaction', async (interaction) => {
    const actor: Actor = { guildId: interaction.guildId, userId: interaction.userId, via: 'command' };
    const { what } = interaction;
    const command = what.kind === 'command' ? what : null;
    const choice = what.kind === 'choice' ? what.id : '';
    /** What follows `prefix` in the pressed button's ID, or null for another button. */
    const after = (prefix: string): string | null => (choice.startsWith(prefix) ? choice.slice(prefix.length) : null);
    const previewId = after('clear:confirm:') as EntityId | null;
    const clearId = after('clears:cancel:') as EntityId | null;
    const older = after('clears:after:');
    try {
      if (previewId !== null) await confirm(interaction, actor, previewId);
      else if (clearId !== null) await cancel(interaction, actor, clearId);
      else if (older !== null) await clears(interaction, actor, older);
      else if (command?.name === 'clear') await preview(interaction, actor, command.options);
      else if (command?.name === 'clears' || choice === 'clears:refresh') await clears(interaction, actor);
      else if (command?.name === 'about') await show(interaction, `Version ${about.version}, free software under the AGPL-3.0 licence.\nSource: <${about.sourceUrl}>`);
      else if (choice === 'clear:cancel') await show(interaction, 'Cancelled. Nothing was deleted.');
      else await interaction.tell({ text: 'I do not know this command. Discord may still be showing one from an older version.' });
    } catch (problem) {
      await interaction.tell({ text: 'Something went wrong inside the bot, and it was written to the log.' });
      throw problem;
    }
  });
}
