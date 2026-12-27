import type { DatabaseSync } from 'node:sqlite';
import type { EntityId, GuildId, Millis, UserId } from '../core/index.ts';

export type ActionKind = 'warn' | 'timeout' | 'untimeout' | 'kick' | 'ban' | 'unban';
export type ActionState = 'due' | 'withdrawn' | 'requested' | 'applied' | 'failed' | 'uncertain';
export interface ActionRow {
  id: EntityId; guildId: GuildId; memberId: UserId; actorId: UserId | null; automatic: boolean; kind: ActionKind;
  reason: string; durationMs: number | null; state: ActionState; causedBy: EntityId | null; createdAt: Millis;
}

/** Only `moderation` uses these. */
export interface ModerationQueries {
  insert(action: ActionRow): void;
  /** Says what came of a request. */
  settle(id: EntityId, state: ActionState): void;
  /** Every one whose answer is not known yet, in every server, oldest first. */
  requested(): ActionRow[];
}

export function moderationQueries(db: DatabaseSync): ModerationQueries {
  const columns = 'id, guild_id, member_id, actor_id, automatic, kind, reason, duration_ms, state, caused_by, created_at';
  const insert = db.prepare(`INSERT INTO moderation_action (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const settle = db.prepare('UPDATE moderation_action SET state = ? WHERE id = ?');
  const requested = db.prepare(`SELECT ${columns} FROM moderation_action WHERE state = 'requested' ORDER BY id`);
  return {
    insert: (a) => {
      insert.run(a.id, a.guildId, a.memberId, a.actorId, a.automatic ? 1 : 0, a.kind, a.reason, a.durationMs, a.state, a.causedBy, a.createdAt);
    },
    settle: (id, state) => {
      settle.run(state, id);
    },
    requested: () => requested.all().map((row) => ({
      id: row.id as EntityId, guildId: row.guild_id as GuildId, memberId: row.member_id as UserId, actorId: row.actor_id as UserId | null,
      automatic: row.automatic === 1, kind: row.kind as ActionKind, reason: row.reason as string, durationMs: row.duration_ms as number | null,
      state: row.state as ActionState, causedBy: row.caused_by as EntityId | null, createdAt: row.created_at as Millis,
    })),
  };
}
