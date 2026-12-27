import { type Access, type AccessError, type Capability, type DiscordPermission, manageMessages, needs } from '../access/index.ts';
import type { Clearing, ClearingError, ClearPreview, ClearView } from '../clearing/index.ts';
import type { Actor, ChannelId, EntityId, Log } from '../core/index.ts';
import type { CommandDefinition, DiscordClient, InteractionView } from '../discord/index.ts';

export const definitions: CommandDefinition[] = [
  { name: 'clear', description: 'Delete every message in this channel. Shows what will happen first.', neededPermissions: manageMessages },
];

const permissionNames: Record<DiscordPermission, string> = {
  manageMessages: 'Manage Messages', viewChannel: 'View Channel', readMessageHistory: 'Read Message History',
};
const list = (permissions: readonly DiscordPermission[]): string => permissions.map((p) => `**${permissionNames[p]}**`).join(', ');
const messages = (count: number): string => (count === 1 ? '1 message' : `${count.toLocaleString('en-US')} messages`);

function previewText(preview: ClearPreview): string {
  const where = preview.channels.map((c) => `<#${c.id}>`).join(', ');
  return [
    `Delete every message in ${where}, pinned ones included?`,
    'Method: in place. The channel stays, and its messages are deleted. Those older than 14 days go one at a time, which is slow.',
    'Threads stay, and so does anything posted after you confirm. **Deleted messages cannot be brought back.**',
  ].join('\n');
}

export function reportText(view: ClearView): string {
  return view.targets.map((t) => {
    const lines = [`Deleted ${t.countIsMinimum ? 'at least ' : ''}${messages(t.deleted)} from <#${t.channelId}>.`];
    if (t.undeletable > 0) lines.push(`${messages(t.undeletable)} could not be deleted.`);
    if (t.failure?.code === 'forbidden') lines.push(`Stopped: I no longer have ${list(needs[t.failure.capability])} there.`);
    if (t.failure?.code === 'rejected') lines.push(`Stopped: Discord refused with code ${t.failure.discordCode}.`);
    if (t.state === 'cancelled') lines.push('Stopped by a problem inside the bot. Use `/clear` to delete the rest.');
    if (view.clean) lines.push('The channel is clean.');
    return lines.join(' ');
  }).join('\n');
}

export function registerCommands({ discord, access, clearing, log }: { discord: DiscordClient; access: Access; clearing: Clearing; log: Log }): void {
  function refusalText(error: AccessError | ClearingError, actor: Actor): string {
    const lacking = (cap: Capability, channel?: ChannelId) => access.botLacks(actor.guildId, cap, channel);
    switch (error.code) {
      case 'actorMissing': return `You need ${list(needs[error.capability])} in this channel to clear it. Nothing was deleted.`;
      case 'botMissing': return `I need ${list(lacking(error.capability, error.channelId))} in this channel to clear it. Nothing was deleted.`;
      case 'notInServer': return 'You are not in this server. Nothing was deleted.';
      case 'cannotCheck': return 'Discord is not answering, so I could not check your permissions. Nothing was deleted. Try again shortly.';
      case 'unsupportedChannel': return 'I can only clear ordinary text channels for now. Nothing was deleted.';
      case 'channelBusy': return 'This channel is already being cleared.';
      case 'previewExpired': return 'This confirmation was already used or is too old. Use `/clear` again.';
      case 'notFound': return 'Only the person who used `/clear` can confirm it.';
    }
  }

  async function preview(interaction: InteractionView, actor: Actor): Promise<void> {
    const made = await clearing.preview(actor, { targets: [interaction.channelId], method: 'inPlace', filter: { keepPinned: false } });
    if (!made.ok) return show(interaction, refusalText(made.error, actor));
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
      return (await interaction.update({ text: reportText(view) })).ok;
    };
    try {
      const started = await clearing.start(actor, previewId, 'confirmed', { report });
      if (started.ok) await show(interaction, `Clearing ${started.value.targets.map((t) => `<#${t.channelId}>`).join(', ')}…`);
      // The message may already show a running clear, so it is left alone.
      else if (started.error.code === 'previewExpired' || started.error.code === 'notFound') await interaction.tell({ text: refusalText(started.error, actor) });
      else await show(interaction, refusalText(started.error, actor));
    } finally {
      announced.resolve();
    }
  }

  async function show(interaction: InteractionView, text: string, choices?: { id: string; label: string; danger?: boolean }[]): Promise<void> {
    const shown = await interaction.update({ text, ...(choices ? { choices } : {}) });
    if (!shown.ok) log('warn', 'reply.notShown', { reason: shown.error.code });
  }

  discord.on('interaction', async (interaction) => {
    const actor: Actor = { guildId: interaction.guildId, userId: interaction.userId, via: 'command' };
    const { what } = interaction;
    const previewId = what.kind === 'choice' && what.id.startsWith('clear:confirm:') ? (what.id.slice('clear:confirm:'.length) as EntityId) : null;
    try {
      if (previewId !== null) await confirm(interaction, actor, previewId);
      else if (what.kind === 'command' && what.name === 'clear') await preview(interaction, actor);
      else if (what.kind === 'choice' && what.id === 'clear:cancel') await show(interaction, 'Cancelled. Nothing was deleted.');
      else await interaction.tell({ text: 'I do not know this command. Discord may still be showing one from an older version.' });
    } catch (problem) {
      await interaction.tell({ text: 'Something went wrong inside the bot, and it was written to the log.' });
      throw problem;
    }
  });
}
