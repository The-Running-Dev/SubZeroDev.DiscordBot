import { setTimeout as wait } from 'node:timers/promises';
import { createAccess } from '../access/index.ts';
import { createClearing, type Pace, usualPace } from '../clearing/index.ts';
import { definitions, registerCommands } from '../commands/index.ts';
import { type AppError, fail, type GuildId, type Log, ok, type Result } from '../core/index.ts';
import { createDiscord } from '../discord/index.ts';
import { isNotWritable, openStore } from '../store/index.ts';

export interface Settings { token: string; dataDirectory: string; /** Only tests change where Discord is. */ api?: string; /** Only tests wait less. */ pace?: Partial<Pace> }
export interface Bot { stop(): Promise<void> }

export async function startBot(settings: Settings, log: Log): Promise<Result<Bot, AppError>> {
  const opened = openStore(settings.dataDirectory);
  if (!opened.ok) return opened;
  const store = opened.value;
  const discord = createDiscord({ token: settings.token, log, ...(settings.api === undefined ? {} : { api: settings.api }) });
  const access = createAccess(discord);
  const pace = { ...usualPace, ...settings.pace };
  const clearing = createClearing({ discord, access, store, log, pace });
  const stopping = new AbortController();

  async function remember(guildIds: GuildId[]): Promise<void> {
    const at = discord.serverTime();
    while (!stopping.signal.aborted) {
      try {
        store.transaction((tx) => {
          for (const id of guildIds) tx.guilds.ensure(id, at);
        });
        return;
      } catch (problem) {
        if (!isNotWritable(problem)) throw problem;
      }
      log('warn', 'guilds.cannotSave');
      await wait(pace.saving, undefined, { signal: stopping.signal }).catch(() => undefined);
    }
  }

  registerCommands({ discord, access, clearing, log });
  discord.on('ready', ({ guildIds }) => remember(guildIds));
  discord.on('guildJoined', ({ guildId }) => remember([guildId]));
  discord.on('ready', async () => {
    const registered = await discord.registerCommands(definitions);
    if (!registered.ok) log('error', 'commands.notRegistered', { reason: registered.error.code });
  });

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
