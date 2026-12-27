import type { Access, AccessError } from '../access/index.ts';
import {
  type Actor, type ChannelId, type EntityId, fail, type GuildId, type Log, type Millis, newEntityId, ok, type Result, snowflakeAt, type UserId,
} from '../core/index.ts';
import type { DiscordClient } from '../discord/index.ts';
import type { ClearRow, ClearStatus, Store, StoredFailure, StoredFilter, TargetRow, TargetState } from '../store/index.ts';
import { createEngine } from './engine.ts';

export type ClearingError = { module: 'clearing' } & (
  | { code: 'unsupportedChannel' }
  | { code: 'channelBusy'; clearId: EntityId }
  /** Used already, too old, or made before the bot restarted. */
  | { code: 'previewExpired' }
  | { code: 'notFound' });

export type ClearFilter = StoredFilter;
export type ClearFailure = StoredFailure;
export type Confirmation = 'confirmed' | 'skipped';
export interface ClearRequest { targets: [ChannelId]; method: 'inPlace'; filter: ClearFilter }
export interface ClearPreview {
  id: EntityId; expiresAt: Millis; method: 'inPlace'; filter: ClearFilter; channels: { id: ChannelId; name: string; kind: 'text' }[];
}
export interface ClearView {
  id: EntityId; status: ClearStatus; clean: boolean | null; method: ClearRow['method']; filter: ClearFilter;
  requestedBy: UserId | null; source: ClearRow['source']; confirmation: Confirmation | null; createdAt: Millis; finishedAt: Millis | null;
  targets: { channelId: ChannelId; name: string; state: TargetState; deleted: number; countIsMinimum: boolean; undeletable: number; failure: ClearFailure | null }[];
}
/** `report` answers false once Discord stops allowing edits. */
export interface ProgressPlace { report(view: ClearView): Promise<boolean> }

export interface Clearing {
  preview(actor: Actor, request: ClearRequest): Promise<Result<ClearPreview, AccessError | ClearingError>>;
  /** Messages posted after the moment of this call are never deleted. */
  start(actor: Actor, previewId: EntityId, confirmation: Confirmation, progress?: ProgressPlace): Promise<Result<ClearView, AccessError | ClearingError>>;
  /** Does the deleting. Returns after `signal` aborts. */
  run(signal: AbortSignal): Promise<void>;
}

export interface ClearingParts { discord: Pick<DiscordClient, 'guild' | 'requests' | 'serverTime'>; access: Access; store: Store; log: Log }

const previewLifetime = 15 * 60_000;

export function viewOf(clear: ClearRow, targets: TargetRow[]): ClearView {
  const ended = clear.status === 'finished' || clear.status === 'cancelled';
  return {
    id: clear.id, status: clear.status, clean: ended ? targets.every((t) => t.state === 'done' && t.undeletable === 0) : null,
    method: clear.method, filter: clear.filter, requestedBy: clear.requestedBy, source: clear.source, confirmation: clear.confirmation,
    createdAt: clear.createdAt, finishedAt: clear.finishedAt,
    targets: targets.map((t) => ({
      channelId: t.channelId, name: t.channelName, state: t.state, deleted: t.deleted, countIsMinimum: t.countIsMinimum,
      undeletable: t.undeletable, failure: t.failure,
    })),
  };
}

export function createClearing(parts: ClearingParts): Clearing {
  const { discord, access, store, log } = parts;
  const engine = createEngine(parts);
  const previews = new Map<EntityId, { preview: ClearPreview; guildId: GuildId; userId: UserId }>();

  /** Asks again each time, because rights and channels change between a preview and its confirmation. */
  async function clearable(actor: Actor, channelId: ChannelId): Promise<Result<ClearPreview['channels'][number], AccessError | ClearingError>> {
    const known = discord.guild(actor.guildId);
    if (known?.available && !known.channels.has(channelId)) return fail({ module: 'clearing', code: 'unsupportedChannel' });
    const allowed = await access.check(actor, 'clearInPlace', channelId);
    if (!allowed.ok) return allowed;
    const channel = discord.guild(actor.guildId)?.channels.get(channelId);
    if (channel?.kind !== 'text') return fail({ module: 'clearing', code: 'unsupportedChannel' });
    const possible = access.checkBot(actor.guildId, 'clearInPlace', channelId);
    if (!possible.ok) return possible;
    const busy = store.transaction((tx) => tx.clears.holding(channelId));
    if (busy !== null) return fail({ module: 'clearing', code: 'channelBusy', clearId: busy });
    return ok({ id: channelId, name: channel.name, kind: channel.kind });
  }

  return {
    async preview(actor, request) {
      const channel = await clearable(actor, request.targets[0]);
      if (!channel.ok) return channel;
      const now = discord.serverTime();
      for (const [id, made] of previews) if (made.preview.expiresAt <= now) previews.delete(id);
      const preview: ClearPreview = {
        id: newEntityId(now), expiresAt: (now + previewLifetime) as Millis, method: request.method, filter: request.filter, channels: [channel.value],
      };
      previews.set(preview.id, { preview, guildId: actor.guildId, userId: actor.userId });
      return ok(preview);
    },

    async start(actor, previewId, confirmation, progress) {
      // Nothing may wait before these lines: they fix the moment of confirming and use the preview up.
      const now = discord.serverTime();
      const made = previews.get(previewId);
      if (made && (made.guildId !== actor.guildId || made.userId !== actor.userId)) return fail({ module: 'clearing', code: 'notFound' });
      previews.delete(previewId);
      const target = made?.preview.channels[0];
      if (!made || !target || made.preview.expiresAt <= now) return fail({ module: 'clearing', code: 'previewExpired' });

      const channel = await clearable(actor, target.id);
      if (!channel.ok) return channel;
      const clear: ClearRow = {
        id: newEntityId(now), guildId: actor.guildId, requestedBy: actor.userId, source: actor.via, method: made.preview.method,
        filter: made.preview.filter, cutoffId: snowflakeAt(now), confirmation, status: 'queued', createdAt: now, finishedAt: null,
      };
      const row: TargetRow = {
        clearId: clear.id, position: 0, channelId: target.id, channelName: channel.value.name, kind: channel.value.kind, state: 'pending',
        cursorId: null, deleted: 0, undeletable: 0, countIsMinimum: false, failure: null,
      };
      // No wait since `clearable` looked for a running clear, so none can have started.
      store.transaction((tx) => tx.clears.insert(clear, [row]));
      log('info', 'clear.started', { clearId: clear.id, guildId: clear.guildId, channelId: target.id });
      engine.add(clear.id, progress);
      return ok(viewOf(clear, [row]));
    },

    run: engine.run,
  };
}
