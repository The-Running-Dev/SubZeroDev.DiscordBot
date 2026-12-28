import type { Actor } from '../core/index.ts';
import type { CommandDefinition, InteractionView, OutgoingMessage } from '../discord/index.ts';
import type { Servers } from '../servers/index.ts';

export const myDataDefinition: CommandDefinition = {
  name: 'my-data', description: 'What this bot holds about you.', neededPermissions: null,
  subcommands: [{ name: 'delete', description: 'Delete everything this bot holds about you in this server. Asks first.' }],
};

export interface MyDataNeeds {
  servers: Pick<Servers, 'eraseMyData'>;
  publicUrl: string;
  show(interaction: InteractionView, message: string | OutgoingMessage, choices?: OutgoingMessage['choices']): Promise<void>;
}

/** Answers `/my-data` and its buttons; false for anything else. It is about whoever asks, so no permission is checked. */
export function myDataCommands({ servers, publicUrl, show }: MyDataNeeds): (interaction: InteractionView, actor: Actor) => Promise<boolean> {
  const everywhere = `For every server at once, sign in at <${publicUrl}/#/my-data>.`;
  return async (interaction, actor) => {
    const { what } = interaction;
    if (what.kind === 'command' && what.name === 'my-data delete') {
      await show(interaction, [
        '**Delete everything this bot holds about you in this server?**',
        'This removes your level and XP, the warnings and punishments recorded about you, and your name from records and the log. Roles you hold and messages you posted stay as they are.',
        'It cannot be undone.',
        everywhere,
      ].join('\n'), [
        { id: 'mydata:delete', label: 'Delete my data', danger: true },
        { id: 'mydata:cancel', label: 'Cancel' },
      ]);
      return true;
    }
    if (what.kind !== 'choice' || !what.id.startsWith('mydata:')) return false;
    if (what.id !== 'mydata:delete') {
      await show(interaction, 'Cancelled. Nothing was deleted.');
      return true;
    }
    const erased = await servers.eraseMyData(actor.userId, actor.guildId);
    await show(interaction, erased.ok
      ? `What this bot held about you in this server is deleted. A temporary ban that is still running ends on time, and a clear that is still running forgets you when it ends.\n${everywhere}`
      : 'I cannot save anything right now, so nothing was deleted. Try again shortly.');
    return true;
  };
}
