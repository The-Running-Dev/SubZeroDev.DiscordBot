import { isDeepStrictEqual } from 'node:util';
import type { Access, AccessError } from '../access/index.ts';
import { type Actor, type ChannelId, fail, type GuildId, type Log, type Millis, ok, parseSnowflake, type Result, type RoleId } from '../core/index.ts';
import type { DiscordClient } from '../discord/index.ts';
import { isNotWritable, type SettingRow, type Store, type Tx } from '../store/index.ts';

export type Feature = 'general' | 'clearing' | 'moderation' | 'welcome' | 'goodbye' | 'autoRoles' | 'selfRoles' | 'levels';
export interface FeatureConfig {
  general: { logChannelId: ChannelId | null; timeZone: string };
  clearing: Record<string, never>;
  moderation: { rule: WarningRule | null };
  /** `{member}`, `{server}` and `{count}` in the text are filled in. */
  welcome: { channelId: ChannelId | null; text: string };
  goodbye: { channelId: ChannelId | null; text: string };
  autoRoles: { roleIds: RoleId[] };
  selfRoles: Record<string, never>;
  /** The XP of a level `rewards` gives a role at is in the levels module; voice time uses `xpPerVoiceMinute`. */
  levels: { xpPerMessage: number; cooldownSeconds: number; xpPerVoiceMinute: number; excludedChannelIds: ChannelId[]; rewards: LevelReward[] };
}
export interface LevelReward { level: number; roleId: RoleId }
export type Punishment = { kind: 'timeout'; durationMs: number } | { kind: 'kick' } | { kind: 'ban'; durationMs: number | null };
/** What a member gets when their active warnings reach the number; null is no rule. */
export interface WarningRule { warnings: number; punishment: Punishment }

const day = 86_400_000;
/** What Discord takes for a timeout. */
export const longestTimeoutMs = 28 * day;
export const shortestBanMs = 60_000;
/** 5 years, with a leap day. */
export const longestBanMs = 1826 * day;
export const mostWarnings = 50;
export const longestGreeting = 1500;
export const mostAutoRoles = 10;
export const mostXp = 1000;
export const longestCooldownSeconds = 3600;
export const mostExcludedChannels = 500;
export const mostRewards = 50;
export const highestRewardLevel = 1000;
export interface Setting<F extends Feature> { enabled: boolean; config: FeatureConfig[F]; revision: number }
export type AllSettings = { [F in Feature]: Setting<F> };
export type SettingsError = { module: 'settings' } & (
  | { code: 'invalid'; field: string; problem: string }
  /** Somebody else saved first. */
  | { code: 'outdated'; current: Setting<Feature> }
  | { code: 'notWritable' });

export interface Settings {
  /** For the bot's own use: it asks nobody's rights, so it never answers a person directly. */
  read<F extends Feature>(guild: GuildId, feature: F): Setting<F>;
  view(actor: Actor): Promise<Result<AllSettings, AccessError>>;
  change<F extends Feature>(actor: Actor, feature: F, next: { enabled: boolean; config: FeatureConfig[F] }, revision: number): Promise<Result<Setting<F>, AccessError | SettingsError>>;
  /** Runs in the same transaction as the change that switched a feature on or off. */
  onSwitched(handler: (tx: Tx, guild: GuildId, feature: Feature, enabled: boolean, now: Millis) => void): void;
  /** Makes what referred to a channel that has been replaced refer to the new one. */
  channelReplaced(tx: Tx, guild: GuildId, from: ChannelId, to: ChannelId): void;
}

export const features: readonly Feature[] = ['general', 'clearing', 'moderation', 'welcome', 'goodbye', 'autoRoles', 'selfRoles', 'levels'];
/** What applies until the first change. */
const defaults: AllSettings = {
  general: { enabled: true, config: { logChannelId: null, timeZone: 'UTC' }, revision: 0 },
  clearing: { enabled: true, config: {}, revision: 0 },
  moderation: { enabled: true, config: { rule: null }, revision: 0 },
  welcome: { enabled: false, config: { channelId: null, text: 'Welcome to {server}, {member}!' }, revision: 0 },
  goodbye: { enabled: false, config: { channelId: null, text: '{member} has left {server}.' }, revision: 0 },
  autoRoles: { enabled: false, config: { roleIds: [] }, revision: 0 },
  selfRoles: { enabled: false, config: {}, revision: 0 },
  levels: { enabled: false, config: { xpPerMessage: 20, cooldownSeconds: 60, xpPerVoiceMinute: 5, excludedChannelIds: [], rewards: [] }, revision: 0 },
};

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
type Problem = Extract<SettingsError, { code: 'invalid' }>;
const wrong = (field: string, problem: string) => fail({ module: 'settings', code: 'invalid', field, problem } as const);

function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

const whole = (value: unknown, least: number, most: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= least && value <= most;

function readPunishment(value: unknown): Result<Punishment, Problem> {
  const { kind, durationMs } = isFields(value) ? value : {} as Fields;
  if (kind === 'kick') return ok({ kind });
  if (kind === 'timeout') {
    return whole(durationMs, 1, longestTimeoutMs) ? ok({ kind, durationMs }) : wrong('rule.durationMs', 'must be a timeout of at most 28 days');
  }
  if (kind !== 'ban') return wrong('rule.punishment', 'must be a timeout, a kick or a ban');
  if (durationMs === null) return ok({ kind, durationMs });
  return whole(durationMs, shortestBanMs, longestBanMs) ? ok({ kind, durationMs }) : wrong('rule.durationMs', 'must be a ban of 1 minute to 5 years, or for good');
}

function readRule(value: unknown): Result<WarningRule | null, Problem> {
  if (value === null || value === undefined) return ok(null);
  if (!isFields(value)) return wrong('rule', 'is not a rule');
  const { warnings } = value;
  if (!whole(warnings, 1, mostWarnings)) return wrong('rule.warnings', `must be a whole number from 1 to ${mostWarnings}`);
  const punishment = readPunishment(value.punishment);
  return punishment.ok ? ok({ warnings, punishment: punishment.value }) : punishment;
}

function readGreeting(value: unknown): Result<FeatureConfig['welcome'], Problem> {
  if (!isFields(value)) return wrong('config', 'is missing');
  const { channelId, text } = value;
  const channel = typeof channelId === 'string' ? parseSnowflake(channelId) : null;
  if (channelId !== null && channel === null) return wrong('channelId', 'is not a channel');
  if (typeof text !== 'string' || text.length > longestGreeting) return wrong('text', `must be at most ${longestGreeting} characters`);
  return ok({ channelId: channel as ChannelId | null, text });
}

function readLevels(value: unknown): Result<FeatureConfig['levels'], Problem> {
  if (!isFields(value)) return wrong('config', 'is missing');
  const { xpPerMessage, cooldownSeconds, xpPerVoiceMinute, excludedChannelIds, rewards } = value;
  if (!whole(xpPerMessage, 0, mostXp)) return wrong('xpPerMessage', `must be a whole number from 0 to ${mostXp}`);
  if (!whole(cooldownSeconds, 0, longestCooldownSeconds)) return wrong('cooldownSeconds', `must be a whole number from 0 to ${longestCooldownSeconds}`);
  if (!whole(xpPerVoiceMinute, 0, mostXp)) return wrong('xpPerVoiceMinute', `must be a whole number from 0 to ${mostXp}`);
  if (!Array.isArray(excludedChannelIds) || excludedChannelIds.length > mostExcludedChannels) return wrong('excludedChannelIds', `must be at most ${mostExcludedChannels} channels`);
  const excluded = excludedChannelIds.map((channel) => (typeof channel === 'string' ? parseSnowflake(channel) : null));
  if (excluded.includes(null)) return wrong('excludedChannelIds', 'are not all channels');
  if (!Array.isArray(rewards) || rewards.length > mostRewards) return wrong('rewards', `must be at most ${mostRewards} rewards`);
  const read: LevelReward[] = [];
  for (const reward of rewards) {
    const { level, roleId } = isFields(reward) ? reward : {} as Fields;
    const role = typeof roleId === 'string' ? parseSnowflake(roleId) : null;
    if (!whole(level, 1, highestRewardLevel) || role === null) return wrong('rewards', `must each be a level from 1 to ${highestRewardLevel} and a role`);
    read.push({ level, roleId: role as RoleId });
  }
  return ok({ xpPerMessage, cooldownSeconds, xpPerVoiceMinute, excludedChannelIds: [...new Set(excluded)] as ChannelId[], rewards: read });
}

/** Each takes what a person or the database gave and answers the settings document, or what is wrong with it. */
const readers: { [F in Feature]: (value: unknown) => Result<FeatureConfig[F], Problem> } = {
  general(value) {
    if (!isFields(value)) return wrong('config', 'is missing');
    const { logChannelId, timeZone } = value;
    const channel = typeof logChannelId === 'string' ? parseSnowflake(logChannelId) : null;
    if (logChannelId !== null && channel === null) return wrong('logChannelId', 'is not a channel');
    if (typeof timeZone !== 'string' || timeZone.length > 64 || !isTimeZone(timeZone)) return wrong('timeZone', 'is not a time zone, such as Europe/Sofia or UTC');
    return ok({ logChannelId: channel as ChannelId | null, timeZone });
  },
  clearing: (value) => (isFields(value) ? ok({}) : wrong('config', 'is missing')),
  moderation(value) {
    if (!isFields(value)) return wrong('config', 'is missing');
    const rule = readRule(value.rule);
    return rule.ok ? ok({ rule: rule.value }) : rule;
  },
  welcome: readGreeting,
  goodbye: readGreeting,
  autoRoles(value) {
    if (!isFields(value) || !Array.isArray(value.roleIds)) return wrong('config', 'is missing');
    const roles = value.roleIds.map((role) => (typeof role === 'string' ? parseSnowflake(role) : null));
    if (roles.includes(null)) return wrong('roleIds', 'are not all roles');
    const unique = [...new Set(roles)] as RoleId[];
    return unique.length > mostAutoRoles ? wrong('roleIds', `can be at most ${mostAutoRoles} roles`) : ok({ roleIds: unique });
  },
  selfRoles: (value) => (isFields(value) ? ok({}) : wrong('config', 'is missing')),
  levels: readLevels,
};

export function createSettings({ access, discord, store, log }: { access: Pick<Access, 'check' | 'checkGrantable'>; discord: Pick<DiscordClient, 'guild' | 'serverTime'>; store: Store; log: Log }): Settings {
  const handlers: Parameters<Settings['onSwitched']>[0][] = [];
  const reported = new Set<string>();

  /** A damaged row turns its feature off in its server, and nothing else. */
  function parse<F extends Feature>(guild: GuildId, feature: F, row: SettingRow | null): Setting<F> {
    const fallback = defaults[feature] as Setting<F>;
    if (row === null) return structuredClone(fallback);
    let config: Result<FeatureConfig[F], Problem>;
    try {
      config = readers[feature](JSON.parse(row.config));
    } catch {
      config = wrong('config', 'is not readable');
    }
    if (config.ok) return { enabled: row.enabled, config: config.value, revision: row.revision };
    const key = `${guild}:${feature}:${row.revision}`;
    if (!reported.has(key)) {
      reported.add(key);
      log('error', 'settings.damaged', { guildId: guild, feature, field: config.error.field });
    }
    // The general settings cannot be off; their defaults post nowhere, which comes to the same.
    return { ...structuredClone(fallback), enabled: feature === 'general', revision: row.revision };
  }

  function takesMessages(guild: GuildId, channel: ChannelId): boolean {
    const kind = discord.guild(guild)?.channels.get(channel)?.kind;
    return kind === 'text' || kind === 'announcement' || kind === 'voice';
  }

  const read = <F extends Feature>(guild: GuildId, feature: F): Setting<F> => parse(guild, feature, store.read((tx) => tx.settings.get(guild, feature)));

  /** A rule hands out a kick or a ban, so it takes the right to do that to make, change or remove one. */
  async function mayChangeRule(actor: Actor, from: WarningRule | null, to: WarningRule | null): Promise<Result<void, AccessError>> {
    if (isDeepStrictEqual(from, to)) return ok(undefined);
    for (const kind of [to?.punishment.kind, from?.punishment.kind]) {
      if (kind !== 'kick' && kind !== 'ban') continue;
      const may = await access.check(actor, kind);
      if (!may.ok) return may;
    }
    return ok(undefined);
  }

  return {
    read,
    async view(actor) {
      const allowed = await access.check(actor, 'manageSettings');
      if (!allowed.ok) return allowed;
      return ok(Object.fromEntries(features.map((feature) => [feature, read(actor.guildId, feature)])) as AllSettings);
    },
    async change(actor, feature, next, revision) {
      const allowed = await access.check(actor, 'manageSettings');
      if (!allowed.ok) return allowed;
      if (!features.includes(feature)) return wrong('feature', 'is not a feature');
      if (typeof next.enabled !== 'boolean') return wrong('enabled', 'must be on or off');
      if (feature === 'general' && !next.enabled) return wrong('enabled', 'the general settings cannot be turned off');
      const config = readers[feature](next.config);
      if (!config.ok) return config;
      const guild = actor.guildId;
      if (feature === 'moderation') {
        // Judged against the settings of the revision given: with any other, nothing is saved anyway.
        const before = read(guild, 'moderation');
        if (before.revision !== revision) return fail({ module: 'settings', code: 'outdated', current: before } as const);
        const may = await mayChangeRule(actor, before.config.rule, (config.value as FeatureConfig['moderation']).rule);
        if (!may.ok) return may;
      }
      if (feature === 'autoRoles') {
        const before = read(guild, 'autoRoles');
        if (before.revision !== revision) return fail({ module: 'settings', code: 'outdated', current: before } as const);
        // Switching it on has them all given out, so then each is judged; otherwise only those that are added.
        const { roleIds } = config.value as FeatureConfig['autoRoles'];
        const chosen = next.enabled && !before.enabled ? roleIds : roleIds.filter((role) => !before.config.roleIds.includes(role));
        const may = chosen.length === 0 ? ok(undefined) : await access.checkGrantable(actor, chosen);
        if (!may.ok) return may;
      }
      if (feature === 'levels') {
        const before = read(guild, 'levels');
        if (before.revision !== revision) return fail({ module: 'settings', code: 'outdated', current: before } as const);
        // As for automatic roles: switching on judges every reward's role, and otherwise only the rewards that are new.
        const { rewards } = config.value as FeatureConfig['levels'];
        const known = new Set(before.config.rewards.map(({ level, roleId }) => `${level} ${roleId}`));
        const chosen = next.enabled && !before.enabled ? rewards : rewards.filter(({ level, roleId }) => !known.has(`${level} ${roleId}`));
        const may = chosen.length === 0 ? ok(undefined) : await access.checkGrantable(actor, [...new Set(chosen.map((reward) => reward.roleId))]);
        if (!may.ok) return may;
      }
      try {
        return store.transaction((tx) => {
          const now = discord.serverTime();
          const current = parse(guild, feature, tx.settings.get(guild, feature));
          if (current.revision !== revision) return fail({ module: 'settings', code: 'outdated', current } as const);
          if (feature === 'general') {
            const chosen = (config.value as FeatureConfig['general']).logChannelId;
            // One that is kept may have been deleted since; only a new choice has to be there.
            if (chosen !== null && chosen !== (current.config as FeatureConfig['general']).logChannelId && !takesMessages(guild, chosen)) {
              return wrong('logChannelId', 'is not a channel of this server that takes messages');
            }
          }
          if (feature === 'welcome' || feature === 'goodbye') {
            const { channelId, text } = config.value as FeatureConfig['welcome'];
            if (next.enabled && channelId === null) return wrong('channelId', 'has to be chosen first');
            if (next.enabled && text.trim() === '') return wrong('text', 'is empty');
            if (channelId !== null && channelId !== (current.config as FeatureConfig['welcome']).channelId && !takesMessages(guild, channelId)) {
              return wrong('channelId', 'is not a channel of this server that takes messages');
            }
          }
          if (feature === 'levels') {
            const { excludedChannelIds } = config.value as FeatureConfig['levels'];
            const before = current.config as FeatureConfig['levels'];
            // Forum, stage and media channels hold messages too, though nothing of the bot's is sent to them; all have a slow mode.
            const holds = (channel: ChannelId) => takesMessages(guild, channel) || (discord.guild(guild)?.channels.get(channel)?.slowModeSeconds ?? null) !== null;
            if (excludedChannelIds.some((channel) => !before.excludedChannelIds.includes(channel) && !holds(channel))) {
              return wrong('excludedChannelIds', 'are not all channels of this server that hold messages');
            }
          }
          tx.guilds.ensure(guild, now);
          const saved: Setting<typeof feature> = { enabled: next.enabled, config: config.value, revision: current.revision + 1 };
          tx.settings.put(guild, feature, { enabled: saved.enabled, config: JSON.stringify(saved.config), revision: saved.revision });
          if (saved.enabled !== current.enabled) for (const handler of handlers) handler(tx, guild, feature, saved.enabled, now);
          log('info', 'settings.changed', { guildId: guild, feature, enabled: saved.enabled, revision: saved.revision });
          return ok(saved);
        });
      } catch (problem) {
        if (!isNotWritable(problem)) throw problem;
        return fail({ module: 'settings', code: 'notWritable' });
      }
    },
    onSwitched(handler) {
      handlers.push(handler);
    },
    channelReplaced(tx, guild, from, to) {
      for (const [feature, field] of [['general', 'logChannelId'], ['welcome', 'channelId'], ['goodbye', 'channelId']] as const) {
        const row = tx.settings.get(guild, feature);
        if (row === null) continue;
        const current = parse(guild, feature, row);
        const config = current.config as unknown as Fields;
        if (config[field] !== from) continue;
        tx.settings.put(guild, feature, { enabled: current.enabled, config: JSON.stringify({ ...config, [field]: to }), revision: current.revision + 1 });
      }
      const row = tx.settings.get(guild, 'levels');
      if (row === null) return;
      const levels = parse(guild, 'levels', row);
      const { excludedChannelIds } = levels.config;
      if (!excludedChannelIds.includes(from)) return;
      const config = { ...levels.config, excludedChannelIds: excludedChannelIds.map((channel) => (channel === from ? to : channel)) };
      tx.settings.put(guild, 'levels', { enabled: levels.enabled, config: JSON.stringify(config), revision: levels.revision + 1 });
    },
  };
}
