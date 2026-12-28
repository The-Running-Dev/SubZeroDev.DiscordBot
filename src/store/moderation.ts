import type { DatabaseSync } from 'node:sqlite';
import type { EntityId, GuildId, Millis, UserId } from '../core/index.ts';

export type ActionKind = 'warn' | 'timeout' | 'untimeout' | 'kick' | 'ban' | 'unban';
export type ActionState = 'due' | 'withdrawn' | 'requested' | 'applied' | 'failed' | 'uncertain';
export interface ActionRow {
  id: EntityId; guildId: GuildId; memberId: UserId; actorId: UserId | null; automatic: boolean; kind: ActionKind;
  reason: string; durationMs: number | null; state: ActionState; causedBy: EntityId | null; createdAt: Millis;
}
/** A record as it is now; `voidedBy` is null once that person's data was erased. */
export interface StoredAction extends ActionRow { voidedAt: Millis | null; voidedBy: UserId | null }

/** A ban with an end. `banRef` is what the bot wrote into the ban's reason in Discord. */
export interface PendingUnban {
  guildId: GuildId; memberId: UserId; actionId: EntityId | null; banRef: string; dueAt: Millis; attempts: number; nextAttemptAt: Millis;
}

/** Only `moderation` uses these. */
export interface ModerationQueries {
  insert(action: ActionRow): void;
  /** Says what came of a request. */
  settle(id: EntityId, state: ActionState): void;
  /** The member's punishment that waits for someone who may give it; there is never more than one. */
  due(guild: GuildId, member: UserId): ActionRow | undefined;
  /** Says what became of a waiting one, and who decided it; false when it no longer waits. */
  takeUp(id: EntityId, state: 'requested' | 'withdrawn', by: UserId | null): boolean;
  /** Every one whose answer is not known yet, in every server, oldest first. */
  requested(): ActionRow[];
  /** Undefined when this server has no such record. */
  get(guild: GuildId, id: EntityId): StoredAction | undefined;
  /** Newest first: of one member or of everyone, and only those older than `before`. */
  list(guild: GuildId, filter: { member: UserId | null; before: string | null; limit: number }): StoredAction[];
  /** Voids a warning that is not voided yet, and says whether it did. */
  voidWarning(guild: GuildId, id: EntityId, at: Millis, by: UserId): boolean;
  /** How many of the member's warnings count. */
  activeWarnings(guild: GuildId, member: UserId): number;
  /** Deletes a person's records and takes their ID off the ones they acted on. Pending unbans stay. */
  eraseMember(user: UserId, guild: GuildId | null): void;
  /** Removes a record that says nothing a later one will not. */
  forget(id: EntityId): void;
  /** Whether a ban record of the member carries this reference: the last characters of its ID. */
  placedBan(guild: GuildId, member: UserId, ref: string): boolean;
  pendingUnban(guild: GuildId, member: UserId): PendingUnban | undefined;
  /** Replaces the member's pending unban, if there is one. */
  putPendingUnban(pending: PendingUnban): void;
  deletePendingUnban(guild: GuildId, member: UserId): void;
  /** Those whose next attempt is due at `now`, or all of them, the longest overdue first. */
  pendingUnbans(now?: Millis): PendingUnban[];
}

export function moderationQueries(db: DatabaseSync): ModerationQueries {
  const columns = 'id, guild_id, member_id, actor_id, automatic, kind, reason, duration_ms, state, caused_by, created_at';
  const insert = db.prepare(`INSERT INTO moderation_action (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const settle = db.prepare('UPDATE moderation_action SET state = ? WHERE id = ?');
  const requested = db.prepare(`SELECT ${columns} FROM moderation_action WHERE state = 'requested' ORDER BY id`);
  const waiting = db.prepare(`SELECT ${columns} FROM moderation_action WHERE guild_id = ? AND member_id = ? AND state = 'due'`);
  const takeUp = db.prepare("UPDATE moderation_action SET state = ?, actor_id = ? WHERE id = ? AND state = 'due'");
  const all = `${columns}, voided_at, voided_by`;
  const get = db.prepare(`SELECT ${all} FROM moderation_action WHERE guild_id = ? AND id = ?`);
  const ofAll = db.prepare(`SELECT ${all} FROM moderation_action WHERE guild_id = ? AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?`);
  const ofOne = db.prepare(`SELECT ${all} FROM moderation_action WHERE guild_id = ? AND member_id = ? AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?`);
  const voidOne = db.prepare("UPDATE moderation_action SET voided_at = ?, voided_by = ? WHERE guild_id = ? AND id = ? AND kind = 'warn' AND voided_at IS NULL");
  const active = db.prepare("SELECT count(*) AS n FROM moderation_action WHERE guild_id = ? AND member_id = ? AND kind = 'warn' AND state = 'applied' AND voided_at IS NULL");
  const action = (row: Record<string, unknown>): ActionRow => ({
    id: row.id as EntityId, guildId: row.guild_id as GuildId, memberId: row.member_id as UserId, actorId: row.actor_id as UserId | null,
    automatic: row.automatic === 1, kind: row.kind as ActionKind, reason: row.reason as string, durationMs: row.duration_ms as number | null,
    state: row.state as ActionState, causedBy: row.caused_by as EntityId | null, createdAt: row.created_at as Millis,
  });
  const stored = (row: Record<string, unknown>): StoredAction => ({ ...action(row), voidedAt: row.voided_at as Millis | null, voidedBy: row.voided_by as UserId | null });
  const forget = db.prepare('DELETE FROM moderation_action WHERE id = ?');
  const placed = db.prepare("SELECT 1 FROM moderation_action WHERE guild_id = ? AND member_id = ? AND kind = 'ban' AND substr(id, -length(?)) = ?");
  const due = 'guild_id, member_id, action_id, ban_ref, due_at, attempts, next_attempt_at';
  const onePending = db.prepare(`SELECT ${due} FROM pending_unban WHERE guild_id = ? AND member_id = ?`);
  const putPending = db.prepare(`INSERT OR REPLACE INTO pending_unban (${due}) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const dropPending = db.prepare('DELETE FROM pending_unban WHERE guild_id = ? AND member_id = ?');
  const duePending = db.prepare(`SELECT ${due} FROM pending_unban WHERE ? IS NULL OR next_attempt_at <= ? ORDER BY next_attempt_at, guild_id, member_id`);
  const pending = (row: Record<string, unknown>): PendingUnban => ({
    guildId: row.guild_id as GuildId, memberId: row.member_id as UserId, actionId: row.action_id as EntityId | null, banRef: row.ban_ref as string,
    dueAt: row.due_at as Millis, attempts: row.attempts as number, nextAttemptAt: row.next_attempt_at as Millis,
  });
  const erase = [
    'DELETE FROM moderation_action WHERE member_id = ?1',
    'UPDATE moderation_action SET actor_id = NULL WHERE actor_id = ?1',
    'UPDATE moderation_action SET voided_by = NULL WHERE voided_by = ?1',
  ].map((sql) => db.prepare(`${sql} AND (?2 IS NULL OR guild_id = ?2)`));
  return {
    eraseMember(user, guild) {
      for (const statement of erase) statement.run(user, guild);
    },
    due: (guild, member) => {
      const row = waiting.get(guild, member);
      return row && action(row);
    },
    takeUp: (id, state, by) => Number(takeUp.run(state, by, id).changes) > 0,
    forget: (id) => {
      forget.run(id);
    },
    placedBan: (guild, member, ref) => placed.get(guild, member, ref, ref) !== undefined,
    pendingUnban: (guild, member) => {
      const row = onePending.get(guild, member);
      return row && pending(row);
    },
    putPendingUnban: (p) => {
      putPending.run(p.guildId, p.memberId, p.actionId, p.banRef, p.dueAt, p.attempts, p.nextAttemptAt);
    },
    deletePendingUnban: (guild, member) => {
      dropPending.run(guild, member);
    },
    pendingUnbans: (now) => duePending.all(now ?? null, now ?? null).map(pending),
    get: (guild, id) => {
      const row = get.get(guild, id);
      return row && stored(row);
    },
    list: (guild, { member, before, limit }) =>
      (member === null ? ofAll.all(guild, before, before, limit) : ofOne.all(guild, member, before, before, limit)).map(stored),
    voidWarning: (guild, id, at, by) => Number(voidOne.run(at, by, guild, id).changes) > 0,
    activeWarnings: (guild, member) => Number(active.get(guild, member)?.n),
    insert: (a) => {
      insert.run(a.id, a.guildId, a.memberId, a.actorId, a.automatic ? 1 : 0, a.kind, a.reason, a.durationMs, a.state, a.causedBy, a.createdAt);
    },
    settle: (id, state) => {
      settle.run(state, id);
    },
    requested: () => requested.all().map(action),
  };
}
