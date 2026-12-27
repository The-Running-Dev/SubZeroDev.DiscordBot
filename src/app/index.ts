import { setTimeout as wait } from 'node:timers/promises';
import { createAccess } from '../access/index.ts';
import { createClearing, type Pace, usualPace } from '../clearing/index.ts';
import { definitions, registerCommands } from '../commands/index.ts';
import { fail, type GuildId, type Log, type Millis, ok, type Result } from '../core/index.ts';
import { createDiscord, type DiscordClient } from '../discord/index.ts';
import { isNotWritable, newestCopy, openStore, type Store, type StoreError } from '../store/index.ts';
import { explain, type StartError } from './explain.ts';
import { type Health, type HealthServer, serveHealth } from './health.ts';
import { type Settings, version } from './settings.ts';

/** Only tests change where Discord is and wait less. */
export interface Special { api?: string; pace?: Partial<Pace> }
export interface Bot { port: number; stop(): Promise<void> }

/** With these the program stays up, so that its health address keeps naming the problem and nothing starts it over and over. */
const staysUp = new Set<StoreError['code']>(['newerSchema', 'damaged', 'upgradeFailed']);
const day = 24 * 60 * 60 * 1000;
/** Anyone may ask for the health, and each look is a real save, so an answer holds for a while. */
const lookAgain = 5000;

function databaseHealth(store: Store): () => Health['database'] {
  let writable = store.writable();
  let at = performance.now();
  return () => {
    if (performance.now() - at >= lookAgain) {
      writable = store.writable();
      at = performance.now();
    }
    return writable ? 'writable' : 'notWritable';
  };
}

/**
 * Starts the whole bot. A mistake that only a person can fix also counts as started when a new attempt would not
 * help: the bot then does nothing but say what is wrong.
 */
export async function startBot(settings: Settings, log: Log, special: Special = {}): Promise<Result<Bot, StartError>> {
  const opened = openStore(settings.dataDirectory);
  if (opened.ok) return runBot(settings, log, special, opened.value);
  if (!staysUp.has(opened.error.code)) return opened;
  log('error', 'database.notOpened', { reason: opened.error.code, ...explain(opened.error, newestCopy(settings.dataDirectory)) });
  const served = await serveHealth(settings.port, () => ({ healthy: false, version, connection: 'notStarted', database: 'notOpen', wrong: null }));
  return served.ok ? ok({ port: served.value.port, stop: () => served.value.close() }) : served;
}

async function runBot(settings: Settings, log: Log, { api, pace: changed }: Special, store: Store): Promise<Result<Bot, StartError>> {
  const discord = createDiscord({ token: settings.token, log, ...(api === undefined ? {} : { api }) });
  const access = createAccess(discord);
  const pace = { ...usualPace, ...changed };
  const clearing = createClearing({
    discord, access, store, log, pace,
    // Nothing that refers to a channel is stored yet.
    channelReplaced: () => undefined,
  });
  const stopping = new AbortController();
  let wrong: string | null = null;

  const served = await serveHealth(settings.port, healthOf(discord, databaseHealth(store), () => wrong));
  if (!served.ok) {
    await discord.disconnect();
    store.close();
    return served;
  }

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
  function removeOldCopies(): void {
    try {
      store.removeOldCopies(Date.now() as Millis);
    } catch (problem) {
      log('warn', 'copies.notRemoved', { problem: problem instanceof Error ? problem.message : typeof problem });
    }
  }

  registerCommands({ discord, access, clearing, log, about: { version, sourceUrl: settings.sourceUrl } });
  discord.on('ready', ({ guildIds }) => remember(guildIds));
  discord.on('guildJoined', ({ guildId }) => remember([guildId]));
  discord.on('ready', async () => {
    const registered = await discord.registerCommands(definitions);
    if (!registered.ok) log('error', 'commands.notRegistered', { reason: registered.error.code });
  });
  discord.on('refused', async (reason) => {
    const explained = explain(reason, null);
    wrong = explained.setting;
    log('error', 'discord.refused', { reason: reason.code, ...explained });
    // What was under way goes on at the next start.
    stopping.abort();
  });

  removeOldCopies();
  const cleaning = setInterval(removeOldCopies, day);
  const engine = clearing.run(stopping.signal);
  const bot = stoppable(served.value, async () => {
    clearInterval(cleaning);
    const disconnected = discord.disconnect();
    stopping.abort();
    await disconnected;
    await engine;
    store.close();
  });
  const connected = await discord.connect();
  if (!connected.ok && discord.status() !== 'refused') {
    await bot.stop();
    return fail(connected.error);
  }
  return ok(bot);
}

const stoppable = (health: HealthServer, stop: () => Promise<void>): Bot => ({
  port: health.port,
  async stop() {
    await stop();
    await health.close();
  },
});

const healthOf = (discord: DiscordClient, database: () => Health['database'], wrong: () => string | null) => (): Health => {
  const connection = discord.status();
  const saved = database();
  return { healthy: connection === 'ready' && saved === 'writable', version, connection, database: saved, wrong: wrong() };
};
