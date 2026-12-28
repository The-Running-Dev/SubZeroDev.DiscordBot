import type { Access, AccessError } from '../access/index.ts';
import { type Actor, type ChannelId, type EntityId, type GuildId, type Log, type Millis, newEntityId, ok, type Page, type PageRequest, type Result, type UserId } from '../core/index.ts';
import { type DiscordClient, fitMessage } from '../discord/index.ts';
import type { Settings } from '../settings/index.ts';
import { isNotWritable, type LogRow, type Store, type Tx } from '../store/index.ts';

export type LogKind = 'moderation' | 'clear' | 'schedule' | 'levels' | 'problem' | 'dataRequest';
/** People appear only under `member`, `actor` and `author`, and channels only as IDs, under `channel`, `channel2` and so on. */
export type LogDetails = Record<string, string | number | null>;
export interface LogEntry { id: EntityId; kind: LogKind; at: Millis; summary: string; details: LogDetails; posted: boolean }

export interface Journal {
  /** Adds an entry in the caller's transaction. `summary` has no names or IDs. */
  add(tx: Tx, guild: GuildId, entry: { kind: LogKind; summary: string; details: LogDetails }): EntityId;
  /** Newest first. Leaves out the ID of a channel the reader cannot see. */
  list(actor: Actor, page: PageRequest): Promise<Result<Page<LogEntry>, AccessError>>;
  /** Posts to each server's log channel what is due, in the order it happened. */
  postPending(now: Millis): Promise<void>;
  /** Removes entries over 90 days old. */
  prune(now: Millis): void;
  /** Takes a person's ID out of the entries, of one server or of all. */
  eraseMember(tx: Tx, user: UserId, guild: GuildId | null): void;
}

const day = 86_400_000;
const keptFor = 90 * day;
/** After a failed post: the first wait, doubled after each failure up to the longest. */
const firstRetry = 60_000;
const longestRetry = 3_600_000;
/** Of one server's entries, how many one call posts, so that a long queue does not hold the next call back. */
const atOnce = 10;

const isChannel = (key: string): boolean => /^channel\d*$/.test(key);
const people = new Set(['member', 'actor', 'author']);
const labels: Record<string, string> = {
  actor: 'Asked by', member: 'Member', punishment: 'Punishment', needs: 'Needs', author: 'Messages by', method: 'Method', deleted: 'Messages deleted', undeletable: 'Could not be deleted',
  threadsDeleted: 'Threads deleted', threadsKept: 'Threads kept', replaced: 'Channels replaced', channels: 'Number of channels', failed: 'Channels with a problem', notCleared: 'Channels not cleared', role: 'Role', cause: 'Cause',
};

function details(row: LogRow): LogDetails {
  try {
    const value: unknown = JSON.parse(row.details);
    if (typeof value !== 'object' || value === null) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string | number | null] => entry[1] === null || typeof entry[1] === 'string' || typeof entry[1] === 'number'));
  } catch {
    return {};
  }
}

/** What is posted. The bot's messages notify nobody, so a mention only shows the name to those who may see it. */
function text(row: LogRow): string {
  const fields = Object.entries(details(row));
  const channels = fields.flatMap(([key, value]) => (isChannel(key) && value !== null ? [`<#${value}>`] : []));
  const rest = fields.flatMap(([key, value]) => (isChannel(key) || value === null ? [] : [`${labels[key] ?? key}: ${people.has(key) ? `<@${value}>` : value}`]));
  return [row.summary, ...(channels.length > 0 ? [`${channels.length > 1 ? 'Channels' : 'Channel'}: ${channels.join(' ')}`] : []), ...rest].join('\n');
}

export function createJournal({ access, discord, settings, store, log }: {
  access: Pick<Access, 'check'>; discord: Pick<DiscordClient, 'guild' | 'requests' | 'serverTime'>; settings: Pick<Settings, 'read'>; store: Store; log: Log;
}): Journal {
  /** The channel each server's last post went to. A newly chosen one is tried at once, without waiting out the retry. */
  const tried = new Map<GuildId, ChannelId>();
  const posting = new Map<GuildId, Promise<void>>();
  /** Posted, but not yet noted as such because the database could not be written. Noted later, not posted again. */
  const unnoted = new Map<EntityId, Millis>();

  function note(id: EntityId, at: Millis): void {
    unnoted.set(id, at);
    store.transaction((tx) => tx.log.posted(id, at));
    unnoted.delete(id);
  }

  async function postFor(guild: GuildId, now: Millis): Promise<void> {
    for (let sent = 0; sent < atOnce; sent += 1) {
      const row = store.read((tx) => tx.log.oldestWaiting(guild));
      if (!row || !discord.guild(guild)) return;
      const sentAt = unnoted.get(row.id);
      if (sentAt !== undefined) {
        note(row.id, sentAt);
        continue;
      }
      const channel = settings.read(guild, 'general').config.logChannelId;
      if (channel === null || now - row.createdAt > day) {
        store.transaction((tx) => tx.log.giveUp(row.id));
        continue;
      }
      if (tried.get(guild) === channel && (row.nextAttemptAt ?? 0) > now) return;
      // Where the outcome could not be noted, the next round would send the same again.
      if (!store.writable()) return;
      tried.set(guild, channel);
      const posted = await discord.requests(guild, 'events', 'journal').post(channel, fitMessage(text(row)));
      if (!posted.ok) {
        const next = Math.min(now + Math.min(firstRetry * 2 ** row.attempts, longestRetry), row.createdAt + day) as Millis;
        store.transaction((tx) => (now >= row.createdAt + day ? tx.log.giveUp(row.id) : tx.log.retry(row.id, next)));
        log('warn', 'log.notPosted', { guildId: guild, entryId: row.id, reason: posted.error.code });
        return;
      }
      note(row.id, now);
    }
  }

  async function postSafely(guild: GuildId, now: Millis): Promise<void> {
    try {
      await postFor(guild, now);
    } catch (problem) {
      log(isNotWritable(problem) ? 'warn' : 'error', 'log.postingStopped', { guildId: guild, problem: problem instanceof Error ? problem.message : typeof problem });
    }
  }

  return {
    eraseMember(tx, user, guild) {
      tx.log.eraseMember(user, guild);
    },
    add(tx, guild, { kind, summary, details: fields }) {
      const now = discord.serverTime();
      const id = newEntityId(now);
      tx.guilds.ensure(guild, now);
      tx.log.insert({ id, guildId: guild, kind, summary, details: JSON.stringify(fields), createdAt: now, postedAt: null, attempts: 0, nextAttemptAt: now });
      return id;
    },

    async list(actor, { after, limit }) {
      const allowed = await access.check(actor, 'viewHistory');
      if (!allowed.ok) return allowed;
      if (after !== undefined && !/^[0-9a-z]+$/.test(after)) return ok({ items: [], next: null });
      const size = Math.min(Math.max(Math.trunc(limit ?? 50) || 50, 1), 100);
      const rows = store.read((tx) => tx.log.list(actor.guildId, (after ?? null) as EntityId | null, size + 1));
      const items = rows.slice(0, size).map((row): LogEntry => ({ id: row.id, kind: row.kind as LogKind, at: row.createdAt, summary: row.summary, details: details(row), posted: row.postedAt !== null }));

      const named = new Set(items.flatMap((item) => Object.entries(item.details).flatMap(([key, value]) => (isChannel(key) && typeof value === 'string' ? [value as ChannelId] : []))));
      const checked = await Promise.all([...named].map(async (channel) => ({ channel, answer: await access.check(actor, 'viewServer', channel) })));
      const unknown = checked.find((c) => !c.answer.ok && c.answer.error.code !== 'actorMissing');
      if (unknown && !unknown.answer.ok) return unknown.answer;
      const hidden = new Set<string>(checked.flatMap((c) => (c.answer.ok ? [] : [c.channel])));
      for (const item of items) item.details = Object.fromEntries(Object.entries(item.details).filter(([key, value]) => !isChannel(key) || !hidden.has(String(value))));

      return ok({ items, next: rows.length > size ? (items.at(-1)?.id ?? null) : null });
    },

    async postPending(now) {
      // Each server on its own, so that one waiting on Discord does not hold back the others.
      for (const guild of store.read((tx) => tx.log.waitingGuilds())) {
        if (!posting.has(guild)) posting.set(guild, postSafely(guild, now).finally(() => posting.delete(guild)));
      }
      await Promise.all(posting.values());
    },

    prune(now) {
      store.transaction((tx) => tx.log.prune((now - keptFor) as Millis));
    },
  };
}
