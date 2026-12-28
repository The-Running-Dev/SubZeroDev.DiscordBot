import { setTimeout as wait } from 'node:timers/promises';
import type { AccessError } from '../access/index.ts';
import type { Clearing } from '../clearing/index.ts';
import type { Actor, GuildId, Log, Millis, Result } from '../core/index.ts';
import { type DiscordClient, isPassing } from '../discord/index.ts';
import type { Schedules } from '../schedules/index.ts';
import { isNotWritable, type Store, type Tx } from '../store/index.ts';
import { createPermissionReport, type PermissionGap, type ReportParts } from './report.ts';

export type { PermissionGap } from './report.ts';

/** How long the data of a server is kept after the bot was removed from it. */
const kept = 30 * 24 * 60 * 60 * 1000;

export interface Servers {
  /** Takes the list of all servers the bot is in: finds what was missed while it was offline, and leaves blocked servers. */
  onReady(guildIds: GuildId[], now: Millis): Promise<void>;
  onJoined(guild: GuildId, now: Millis): Promise<void>;
  onRemoved(guild: GuildId, now: Millis): Promise<void>;
  /** Deletes what belongs to servers that the bot left 30 days ago. Does nothing while it is not certain which those are. */
  tick(now: Millis): void;
  /** What the bot cannot do in the server. Empty: nothing is missing. */
  permissionReport(actor: Actor): Promise<Result<PermissionGap[], AccessError>>;
}

/** Waiting times in milliseconds, as in the module `clearing`. */
export interface ServersPace { saving: number; firstRetry: number; longestRetry: number }
export interface ServersParts {
  store: Store; clearing: Pick<Clearing, 'cancelAll'>; schedules: Pick<Schedules, 'holdAll'>; discord: Pick<DiscordClient, 'leave' | 'guild'>; access: ReportParts['access']; settings: ReportParts['settings']; roles: ReportParts['roles']; log: Log; blocked: readonly GuildId[]; pace: ServersPace;
  /** Ends all waiting. What was not saved by then is found at the next start. */
  signal: AbortSignal;
}

export function createServers({ store, clearing, schedules, discord, access, settings, roles, log, blocked, pace, signal }: ServersParts): Servers {
  const isBlocked = (guild: GuildId): boolean => blocked.includes(guild);
  /** Which servers the bot is in has been saved since the program started. */
  let isKnown = false;
  let unsaved = 0;
  let last: Promise<unknown> = Promise.resolve();

  const pause = (ms: number): Promise<void> => wait(ms, undefined, { signal }).catch(() => undefined);

  /** Tries until it is saved. Answers false when the program stops first. */
  async function saveNow(work: (tx: Tx) => void): Promise<boolean> {
    while (!signal.aborted) {
      try {
        store.transaction(work);
        return true;
      } catch (problem) {
        if (!isNotWritable(problem)) throw problem;
      }
      log('warn', 'guilds.cannotSave');
      await pause(pace.saving);
    }
    return false;
  }

  /** Saves in the order of the calls, so that being invited again never ends up before the removal. */
  async function save(work: (tx: Tx) => void): Promise<boolean> {
    unsaved += 1;
    const saving = last.then(() => saveNow(work));
    last = saving.catch(() => undefined);
    try {
      return await saving;
    } finally {
      unsaved -= 1;
    }
  }

  function removed(tx: Tx, guild: GuildId, now: Millis): void {
    tx.guilds.markRemoved(guild, now);
    clearing.cancelAll(tx, guild, 'botRemoved');
    // Held until an admin resumes them, so that adding the bot back never empties a channel.
    schedules.holdAll(tx, guild, 'botRemoved');
  }

  async function leave(guild: GuildId): Promise<void> {
    for (let failures = 1; !signal.aborted; failures += 1) {
      const left = await discord.leave(guild);
      if (left.ok || left.error.code === 'notFound') return log('info', 'guild.blocked', { guildId: guild });
      if (!isPassing(left.error)) return log('error', 'guild.notLeft', { guildId: guild, reason: left.error.code });
      await pause(Math.min(pace.firstRetry * 2 ** (failures - 1), pace.longestRetry));
    }
  }

  return {
    permissionReport: createPermissionReport({ access, discord, settings, roles }),
    async onReady(guildIds, now) {
      const staying = guildIds.filter((id) => !isBlocked(id));
      const saving = save((tx) => {
        const gone = new Set(tx.guilds.present());
        for (const id of staying) {
          tx.guilds.joined(id, now);
          gone.delete(id);
        }
        for (const id of gone) removed(tx, id, now);
      }).then((saved) => { isKnown ||= saved; });
      await Promise.all([saving, ...guildIds.filter(isBlocked).map(leave)]);
    },
    async onJoined(guild, now) {
      if (isBlocked(guild)) await leave(guild);
      else await save((tx) => tx.guilds.joined(guild, now));
    },
    async onRemoved(guild, now) {
      if (await save((tx) => removed(tx, guild, now))) log('info', 'guild.removed', { guildId: guild });
    },
    tick(now) {
      if (!isKnown || unsaved > 0) return;
      try {
        for (const guildId of store.transaction((tx) => tx.guilds.deleteRemoved((now - kept) as Millis))) log('info', 'guild.deleted', { guildId });
      } catch (problem) {
        if (!isNotWritable(problem)) throw problem;
        log('warn', 'guilds.cannotSave');
      }
    },
  };
}
