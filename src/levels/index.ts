import type { Access, AccessError } from '../access/index.ts';
import { type Actor, fail, type Log, ok, type Page, type PageRequest, type Result, type UserId } from '../core/index.ts';
import type { DiscordEvents } from '../discord/index.ts';
import type { Settings } from '../settings/index.ts';
import { isNotWritable, type Store, type XpRow } from '../store/index.ts';

/** `xpIntoLevel` of the `xpForNextLevel` that the next level costs have been earned. */
export interface RankView { userId: UserId; xp: number; level: number; rank: number; xpIntoLevel: number; xpForNextLevel: number }
export type LevelsError = { module: 'levels' } & (
  | { code: 'featureOff' } | { code: 'invalid'; field: string; problem: string } | { code: 'notWritable' });

export interface Levels {
  /** Credits the XP of one message, unless the sender is a bot, the channel is excluded or the last credit is too recent. */
  onMessage(e: DiscordEvents['messagePosted']): Promise<void>;
  /** Null for a member who has earned nothing. */
  rank(actor: Actor, user: UserId): Promise<Result<RankView | null, AccessError | LevelsError>>;
  leaderboard(actor: Actor, page: PageRequest): Promise<Result<Page<RankView>, AccessError | LevelsError>>;
}

/** What it costs to get from a level to the next one. */
const costOf = (level: number): number => 5 * level * level + 50 * level + 100;

function progress(xp: number): { level: number; xpIntoLevel: number; xpForNextLevel: number } {
  let level = 0;
  let rest = xp;
  while (rest >= costOf(level)) rest -= costOf(level++);
  return { level, xpIntoLevel: rest, xpForNextLevel: costOf(level) };
}

/** A level is always worked out from the total XP and never stored. */
export const levelForXp = (xp: number): number => progress(xp).level;

const view = ({ userId, xp, rank }: XpRow): RankView => ({ userId, xp, rank, ...progress(xp) });

export function createLevels({ access, settings, store, log }: { access: Pick<Access, 'check'>; settings: Pick<Settings, 'read'>; store: Store; log: Log }): Levels {
  async function mayView(actor: Actor): Promise<Result<void, AccessError | LevelsError>> {
    const allowed = await access.check(actor, 'viewServer');
    if (!allowed.ok) return allowed;
    return settings.read(actor.guildId, 'levels').enabled ? ok(undefined) : fail({ module: 'levels', code: 'featureOff' });
  }

  return {
    async onMessage({ guildId, channelId, parentId, authorId, isBot, at }) {
      if (isBot) return;
      const { enabled, config } = settings.read(guildId, 'levels');
      if (!enabled || config.xpPerMessage === 0) return;
      if (config.excludedChannelIds.some((excluded) => excluded === channelId || excluded === parentId)) return;
      try {
        store.transaction((tx) => {
          tx.guilds.ensure(guildId, at);
          tx.levels.creditMessage(guildId, authorId, config.xpPerMessage, at, config.cooldownSeconds * 1000);
        });
      } catch (problem) {
        if (!isNotWritable(problem)) throw problem;
        log('error', 'levels.notSaved', { guildId, problem: String(problem) });
      }
    },
    async rank(actor, user) {
      const may = await mayView(actor);
      if (!may.ok) return may;
      const found = store.read((tx) => tx.levels.standing(actor.guildId, user));
      return ok(found ? view(found) : null);
    },
    async leaderboard(actor, { after, limit = 50 }) {
      const may = await mayView(actor);
      if (!may.ok) return may;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail({ module: 'levels', code: 'invalid', field: 'limit', problem: 'must be 1 to 100' });
      if (after !== undefined && !/^\d{1,15}$/.test(after)) return fail({ module: 'levels', code: 'invalid', field: 'after', problem: 'is not a place in the list' });
      // One more than asked for tells whether there is a further page.
      const rows = store.read((tx) => tx.levels.ranking(actor.guildId, Number(after ?? 0), limit + 1));
      const items = rows.slice(0, limit).map(view);
      return ok({ items, next: rows.length > limit ? String(items.at(-1)!.rank) : null });
    },
  };
}
