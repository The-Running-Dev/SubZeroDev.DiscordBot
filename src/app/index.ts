import { createAccess } from '../access/index.ts';
import { createClearing, type Pace, usualPace } from '../clearing/index.ts';
import { definitions, registerCommands } from '../commands/index.ts';
import { fail, type Log, type Millis, ok, type Result } from '../core/index.ts';
import { createDiscord, type DiscordClient, type Limits } from '../discord/index.ts';
import { createIdentity } from '../identity/index.ts';
import { createJournal } from '../journal/index.ts';
import { createSchedules, type Schedules } from '../schedules/index.ts';
import { createServers } from '../servers/index.ts';
import { createSettings } from '../settings/index.ts';
import { createLevels } from '../levels/index.ts';
import { createModeration } from '../moderation/index.ts';
import { createRoles } from '../roles/index.ts';
import { newestCopy, openStore, type Store, type StoreError } from '../store/index.ts';
import { createWeb } from '../web/index.ts';
import { explain, type StartError } from './explain.ts';
import { type Health, type HealthServer, serveHealth, serveMetrics } from './health.ts';
import { type Settings, version } from './settings.ts';

/** Only tests change where Discord is and wait less. */
export interface Special { api?: string; pace?: Partial<Pace>; limits?: Partial<Limits>; now?: () => Millis; postingEvery?: number; tickEvery?: number }
export interface Bot { port: number; metricsPort: number | null; stop(): Promise<void> }

/** With these the program stays up, so that its health address keeps naming the problem and nothing starts it over and over. */
const staysUp = new Set<StoreError['code']>(['newerSchema', 'damaged', 'upgradeFailed']);
const hour = 60 * 60 * 1000;
const day = 24 * hour;
/** How often waiting log entries are looked at. */
const postingEvery = 2000;
/** How often schedules that are due are looked for. */
const tickEvery = 60_000;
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
  return served.ok ? ok({ port: served.value.port, metricsPort: null, stop: () => served.value.close() }) : served;
}

async function runBot(settings: Settings, log: Log, { api, pace: changed, limits, now = () => Date.now() as Millis, postingEvery: posting = postingEvery, tickEvery: ticking = tickEvery }: Special, store: Store): Promise<Result<Bot, StartError>> {
  const discord = createDiscord({ token: settings.token, log, ...(api === undefined ? {} : { api }), ...(limits === undefined ? {} : { limits }) });
  const access = createAccess(discord);
  const pace = { ...usualPace, ...changed };
  const featureSettings = createSettings({ access, discord, store, log });
  const journal = createJournal({ access, discord, settings: featureSettings, store, log });
  // Schedules need clearing, so they are reached through a function that is called only later.
  let schedules: Schedules;
  const levels = createLevels({ access, discord, settings: featureSettings, journal, store, log });
  const roles = createRoles({ access, discord, settings: featureSettings, journal, store, log });
  const clearing = createClearing({
    discord, access, settings: featureSettings, journal, store, log, pace,
    countSelfRoles: roles.countIn,
    channelReplaced: (tx, guild, from, to) => {
      featureSettings.channelReplaced(tx, guild, from, to);
      schedules.channelReplaced(tx, guild, from, to);
      roles.channelReplaced(tx, guild, from, to);
    },
  });
  schedules = createSchedules({ access, discord, settings: featureSettings, journal, clearing, countSelfRoles: roles.countIn, store, log });
  const moderation = createModeration({ access, discord, settings: featureSettings, journal, store, log });
  // Before anything can be asked of it: what was being asked when the program stopped is not asked again.
  await moderation.reconcile();
  featureSettings.onSwitched((tx, guild, feature, enabled, now) => {
    if (feature !== 'clearing') return;
    if (enabled) return schedules.liftFeatureHold(tx, guild, now);
    clearing.cancelAll(tx, guild, 'featureOff');
    schedules.holdAll(tx, guild, 'featureOff');
  });
  const stopping = new AbortController();
  let wrong: string | null = null;

  const { publicUrl, clientSecret, sourceUrl } = settings;
  const identity = createIdentity({ discord, store, log, publicUrl, clientSecret, now });
  const servers = createServers({ store, clearing, schedules, journal, moderation, levels, identity, discord, access, settings: featureSettings, roles, log, blocked: settings.blockedGuildIds, pace, signal: stopping.signal });
  const web = createWeb({ identity, servers, access, settings: featureSettings, journal, clearing, schedules, moderation, roles, levels, discord, log, publicUrl, sourceUrl, version });
  const database = databaseHealth(store);
  const served = await serveHealth(settings.port, healthOf(discord, database, () => wrong), web);
  if (!served.ok) {
    await discord.disconnect();
    store.close();
    return served;
  }
  const metrics = settings.metricsPort === null ? null : await serveMetrics(settings.metricsPort, () => ({
    discord: discord.health(),
    clearing: clearing.health(discord.serverTime()),
    schedules: schedules.health(discord.serverTime()),
    databaseWritable: database() === 'writable',
    servers: store.read((tx) => tx.guilds.present().length),
  }));
  if (metrics && !metrics.ok) {
    await served.value.close();
    await discord.disconnect();
    store.close();
    return metrics;
  }

  /** Only while connected: otherwise the bot may have been invited back without knowing it. */
  function forgetServers(): void {
    if (discord.status() === 'ready') servers.tick(discord.serverTime());
  }
  function removeOldCopies(): void {
    try {
      store.removeOldCopies(Date.now() as Millis);
    } catch (problem) {
      log('warn', 'copies.notRemoved', { problem: problem instanceof Error ? problem.message : typeof problem });
    }
  }

  let logPosted = Promise.resolve();
  /** Entries wait while there is no connection. */
  function postLog(): void {
    if (discord.status() !== 'ready') return;
    logPosted = journal.postPending(discord.serverTime()).catch((problem: unknown) => {
      log('warn', 'log.postingStopped', { problem: problem instanceof Error ? problem.message : typeof problem });
    });
  }
  /** Only while connected: before that there is no time of Discord's to go by, and this computer's may be wrong. */
  function removeOld(): void {
    if (discord.status() !== 'ready') return;
    try {
      journal.prune(discord.serverTime());
      clearing.prune(discord.serverTime());
    } catch (problem) {
      log('warn', 'records.notRemoved', { problem: problem instanceof Error ? problem.message : typeof problem });
    }
  }

  /** Under way, or done. Lifting asks Discord, so a tick can outlast the time between ticks. */
  let lifting: Promise<void> | null = null;
  function liftBans(): void {
    lifting ??= moderation.tick(discord.serverTime(), stopping.signal)
      .catch((problem: unknown) => log('warn', 'bans.notLifted', { problem: problem instanceof Error ? problem.message : typeof problem }))
      .then(() => {
        lifting = null;
      });
  }
  /** Only while connected, as for old records: this computer's time may be wrong. */
  function startDue(): void {
    if (discord.status() !== 'ready') return;
    liftBans();
    try {
      schedules.tick(discord.serverTime());
    } catch (problem) {
      log('warn', 'schedules.notStarted', { problem: problem instanceof Error ? problem.message : typeof problem });
    }
  }

  /** Voice time that is being credited. Giving a reward role can take longer than until the next look. */
  const counting = new Set<Promise<void>>();
  function countVoice(): void {
    if (discord.status() !== 'ready') return;
    const made: Promise<void> = levels.tick(discord.serverTime())
      .catch((problem: unknown) => log('warn', 'levels.voiceNotCounted', { problem: problem instanceof Error ? problem.message : typeof problem }))
      .finally(() => counting.delete(made));
    counting.add(made);
  }

  registerCommands({ discord, access, clearing, schedules, moderation, roles, levels, servers, settings: featureSettings, publicUrl, log, about: { version, sourceUrl: settings.sourceUrl } });
  discord.on('reactionChanged', (e) => roles.onReaction(e));
  discord.on('messagePosted', (e) => levels.onMessage(e));
  discord.on('voicePresence', async (e) => levels.onVoicePresence(e));
  // A role given before someone has agreed to the server's rules would let them past them.
  discord.on('memberJoined', async ({ guildId, member }) => {
    if (!member.pendingScreening) await levels.onMemberJoined(guildId, member.userId);
  });
  discord.on('memberPassedScreening', ({ guildId, member }) => levels.onMemberJoined(guildId, member.userId));
  discord.on('messageDeleted', async ({ guildId, channelId, messageIds }) => roles.onMessagesDeleted(guildId, channelId, messageIds));
  discord.on('memberJoined', ({ guildId, member }) => roles.onMemberJoined(guildId, member));
  discord.on('memberLeft', (left) => roles.onMemberLeft(left));
  discord.on('memberPassedScreening', ({ guildId, member }) => roles.onScreeningPassed(guildId, member));
  discord.on('ready', async ({ guildIds }) => {
    await servers.onReady(guildIds, discord.serverTime());
    forgetServers();
  });
  discord.on('ready', async () => removeOld());
  discord.on('guildJoined', ({ guildId }) => servers.onJoined(guildId, discord.serverTime()));
  discord.on('guildRemoved', ({ guildId }) => servers.onRemoved(guildId, discord.serverTime()));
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
  const cleaning = [setInterval(removeOldCopies, day), setInterval(removeOld, day), setInterval(forgetServers, hour), setInterval(postLog, posting), setInterval(startDue, ticking),
    // Well within a minute, so that each minute of voice time is seen.
    setInterval(countVoice, Math.min(ticking, 5_000))];
  const engine = clearing.run(stopping.signal);
  const bot = stoppable(served.value, metrics?.value.port ?? null, async () => {
    // It reads the database, so it goes first.
    await metrics?.value.close();
    for (const timer of cleaning) clearInterval(timer);
    const disconnected = discord.disconnect();
    stopping.abort();
    await disconnected;
    await engine;
    await logPosted;
    await lifting;
    await Promise.all(counting);
    store.close();
  });
  const connected = await discord.connect();
  if (!connected.ok && discord.status() !== 'refused') {
    await bot.stop();
    return fail(connected.error);
  }
  return ok(bot);
}

const stoppable = (health: HealthServer, metricsPort: number | null, stop: () => Promise<void>): Bot => ({
  port: health.port,
  metricsPort,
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
