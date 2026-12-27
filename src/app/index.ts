import { createAccess } from '../access/index.ts';
import { createClearing } from '../clearing/index.ts';
import { definitions, registerCommands } from '../commands/index.ts';
import { type AppError, fail, type Log, ok, type Result } from '../core/index.ts';
import { createDiscord } from '../discord/index.ts';
import { openStore } from '../store/index.ts';

export interface Settings { token: string; dataDirectory: string; /** Only tests change where Discord is. */ api?: string }
export interface Bot { stop(): Promise<void> }

export async function startBot(settings: Settings, log: Log): Promise<Result<Bot, AppError>> {
  const opened = openStore(settings.dataDirectory);
  if (!opened.ok) return opened;
  const store = opened.value;
  const discord = createDiscord({ token: settings.token, log, ...(settings.api === undefined ? {} : { api: settings.api }) });
  const access = createAccess(discord);
  const clearing = createClearing({ discord, access, store, log });

  registerCommands({ discord, access, clearing, log });
  discord.on('ready', async ({ guildIds }) => {
    store.transaction((tx) => {
      for (const id of guildIds) tx.guilds.ensure(id, discord.serverTime());
    });
    const registered = await discord.registerCommands(definitions);
    if (!registered.ok) log('error', 'commands.notRegistered', { reason: registered.error.code });
  });
  discord.on('guildJoined', async ({ guildId }) => {
    store.transaction((tx) => tx.guilds.ensure(guildId, discord.serverTime()));
  });

  const stopping = new AbortController();
  const engine = clearing.run(stopping.signal);
  const bot: Bot = {
    async stop() {
      await discord.disconnect();
      stopping.abort();
      await engine;
      store.close();
    },
  };
  const connected = await discord.connect();
  if (!connected.ok) {
    await bot.stop();
    return fail(connected.error);
  }
  return ok(bot);
}
