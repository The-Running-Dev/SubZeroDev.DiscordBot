import type { IncomingMessage } from 'node:http';
import { type Access, type AccessError, type DiscordPermission, needed } from '../access/index.ts';
import type { ClearFilter, Clearing, ClearingError, ClearPreview, ClearRequest, Confirmation } from '../clearing/index.ts';
import { type Actor, type ChannelId, type EntityId, parseSnowflake, type UserId } from '../core/index.ts';
import type { GuildView } from '../discord/index.ts';

export type ClearingDoor = Pick<Clearing, 'preview' | 'start' | 'get' | 'cancel' | 'list'>;

/** What the routes need from the server they are part of. */
export interface ClearRoutesNeed<Call extends { request: IncomingMessage; url: URL }> {
  clearing: ClearingDoor;
  access: Pick<Access, 'botLacks'>;
  json(call: Call, status: number, body: unknown): void;
  refuse(call: Call, status: number, code: string, message: string, details?: object): void;
  notFound(call: Call): void;
  body(call: Call): Promise<unknown>;
  inServer(call: Call, id: string, work: (actor: Actor, guild: GuildView) => Promise<void>, cost?: number): Promise<void>;
}

/** How many clears one page holds: more than a server can have unfinished, so all of those are on the first. */
const pageSize = 20;

const permissionNames: Record<DiscordPermission, string> = {
  manageServer: 'Manage Server', manageMessages: 'Manage Messages', viewChannel: 'View Channel',
  readMessageHistory: 'Read Message History', manageThreads: 'Manage Threads', connect: 'Connect', manageChannels: 'Manage Channels', timeoutMembers: 'Timeout Members', kickMembers: 'Kick Members', banMembers: 'Ban Members', manageRoles: 'Manage Roles', addReactions: 'Add Reactions', sendMessages: 'Send Messages', attachFiles: 'Attach Files',
};
const list = (permissions: DiscordPermission[]): string => permissions.map((p) => permissionNames[p]).join(', ').replace(/, ([^,]*)$/, ' and $1');
const whoMayCopy = (needsAdministrator: boolean): string => (needsAdministrator ? 'as only an administrator may' : 'as I do not have that permission myself');

const statuses: Record<(AccessError | ClearingError)['code'], number> = {
  invalidFilter: 400, recreateWithFilter: 400, unsupportedChannel: 400, nothingToClear: 400,
  actorMissing: 403, actorOutranked: 403, protectedMember: 403, roleNotGrantable: 403,
  notFound: 404, notInServer: 404,
  botMissing: 409, botOutranked: 409, protectedChannel: 409, cannotCopyPermissions: 409, channelBusy: 409, previewExpired: 409, tooLateToCancel: 409, featureOff: 409,
  tooMany: 429,
  cannotCheck: 503, notWritable: 503,
};

const fields: Record<keyof ClearFilter, string> = {
  lastN: 'The number of newest messages', authorId: 'The person', authorKind: 'Bots or people', before: '"Before"', after: '"After"', keepPinned: 'Keeping pinned messages',
};

/** The filter in a request, or null when it is not one. The clearing module judges whether its parts go together. */
function readFilter(given: unknown): ClearFilter | null {
  if (typeof given !== 'object' || given === null) return null;
  const { lastN, authorId, authorKind, before, after, keepPinned, ...other } = given as Record<string, unknown>;
  // A filter that is read in part would delete more than was asked for.
  if (Object.keys(other).length > 0 || typeof keepPinned !== 'boolean') return null;
  const filter: ClearFilter = { keepPinned };
  if (lastN !== undefined) {
    if (typeof lastN !== 'number') return null;
    filter.lastN = lastN;
  }
  if (authorId !== undefined) {
    const id = typeof authorId === 'string' ? parseSnowflake(authorId) : null;
    if (id === null) return null;
    filter.authorId = id as string as UserId;
  }
  if (authorKind !== undefined) {
    if (authorKind !== 'bots' && authorKind !== 'people') return null;
    filter.authorKind = authorKind;
  }
  for (const [part, moment] of [['before', before], ['after', after]] as const) {
    if (moment === undefined) continue;
    if (!Number.isSafeInteger(moment)) return null;
    filter[part] = moment as ClearFilter['before'] & number;
  }
  return filter;
}

function readRequest(given: unknown): (ClearRequest & { withCount: boolean }) | null {
  if (typeof given !== 'object' || given === null) return null;
  const { targets, method, filter, withCount } = given as Record<string, unknown>;
  if (!Array.isArray(targets) || targets.length === 0 || typeof withCount !== 'boolean' || (method !== 'inPlace' && method !== 'recreate')) return null;
  const ids = targets.map((id) => (typeof id === 'string' ? parseSnowflake(id) : null));
  const read = readFilter(filter);
  if (read === null || ids.includes(null)) return null;
  return { targets: [...new Set(ids)] as string[] as ChannelId[], method, filter: read, withCount };
}

/** The dashboard's door to clearing. Every answer about who may do what is clearing's own, as it is for the commands. */
export function createClearRoutes<Call extends { request: IncomingMessage; url: URL }>({ clearing, access, json, refuse, notFound, body, inServer }: ClearRoutesNeed<Call>) {
  function why(actor: Actor, guild: GuildView, error: AccessError | ClearingError, channelId?: ChannelId): string {
    const id = ('channelId' in error ? error.channelId : undefined) ?? channelId;
    switch (error.code) {
      case 'actorMissing': return `You need ${list(needed(error.capability, id === undefined ? undefined : guild.channels.get(id)?.kind))} there.`;
      case 'botMissing': return `I need ${list(access.botLacks(actor.guildId, error.capability, id))} there.`;
      case 'notInServer': return 'You are not in this server.';
      // Nothing here acts on a member, so these do not come up.
      case 'actorOutranked': case 'botOutranked': case 'protectedMember': case 'roleNotGrantable': return 'You may not do that.';
      case 'cannotCheck': return 'Discord is not answering, so your permissions could not be checked. Try again shortly.';
      case 'unsupportedChannel': return 'Only text and announcement channels, forums, and the chat of voice channels can be cleared.';
      case 'nothingToClear': return 'None of these channels can be cleared. To see why, choose one alone.';
      case 'tooMany': return error.limit === 100 ? `One clear can have at most ${error.limit} channels.` : `This server already has ${error.limit} clears that have not ended.`;
      case 'invalidFilter': return `${fields[error.field]} cannot be used like this.`;
      case 'recreateWithFilter': return 'Replacing a channel removes everything in it, so choose no filters, or clear it in place.';
      case 'protectedChannel': return 'A Community server needs this channel, so it cannot be replaced. It can be cleared in place.';
      case 'cannotCopyPermissions': return `It has a permission rule that I may not copy, ${whoMayCopy(error.needsAdministrator)}. It can be cleared in place.`;
      case 'channelBusy': return 'This channel is already being cleared.';
      case 'previewExpired': return 'This confirmation was already used or is too old. Press Clear again.';
      case 'notFound': return 'There is nothing here.';
      case 'tooLateToCancel': return 'It is too late to cancel this: it has ended, or the old channel is already being deleted.';
      case 'featureOff': return 'Clearing is turned off in this server.';
      case 'notWritable': return 'Nothing can be saved right now, so nothing was done. Try again shortly.';
    }
  }

  function refused(call: Call, actor: Actor, guild: GuildView, error: AccessError | ClearingError, channelId?: ChannelId): void {
    if (error.code === 'notFound' || error.code === 'notInServer') {
      notFound(call);
      return;
    }
    refuse(call, statuses[error.code], error.code, `${why(actor, guild, error, channelId)} Nothing was deleted.`, 'field' in error ? { field: error.field } : {});
  }

  async function preview(call: Call, actor: Actor, guild: GuildView, request: ClearRequest & { withCount: boolean }): Promise<void> {
    const { withCount, ...asked } = request;
    const made = await clearing.preview(actor, asked, withCount);
    if (!made.ok) return refused(call, actor, guild, made.error, asked.targets.length === 1 ? asked.targets[0] : undefined);
    const excluded = made.value.excluded.map((one: ClearPreview['excluded'][number]) => ({ ...one, why: why(actor, guild, one.reason, one.id) }));
    json(call, 200, { ...made.value, excluded });
  }

  async function show(call: Call, actor: Actor, guild: GuildView, id?: EntityId): Promise<void> {
    const found = id === undefined ? await clearing.list(actor, { after: call.url.searchParams.get('after') ?? undefined, limit: pageSize }) : await clearing.get(actor, id);
    if (!found.ok) return refused(call, actor, guild, found.error);
    json(call, 200, found.value);
  }

  /** `path` is what follows `.../clears`. Answers false when there is nothing to do there. */
  return async function route(call: Call, server: string, path: string): Promise<boolean> {
    const method = call.request.method;
    const read = method === 'GET' || method === 'HEAD';
    const [, id, cancel] = /^(?:\/([^/]+)(\/cancel)?)?$/.exec(path) ?? [undefined, path];
    if (read && cancel === undefined && id !== 'preview') {
      await inServer(call, server, (actor, guild) => show(call, actor, guild, id as EntityId | undefined));
      return true;
    }
    if (method !== 'POST') return false;
    if (cancel !== undefined) {
      await inServer(call, server, async (actor, guild) => {
        const done = await clearing.cancel(actor, id as EntityId);
        if (!done.ok) return refused(call, actor, guild, done.error);
        json(call, 200, done.value);
      });
      return true;
    }
    if (id === 'preview') {
      const request = readRequest(await body(call));
      if (request === null) refuse(call, 400, 'invalid', 'That is not a clear request. Nothing was deleted.');
      // Each channel named is about one more question for Discord.
      else await inServer(call, server, (actor, guild) => preview(call, actor, guild, request), request.targets.length);
      return true;
    }
    if (id !== undefined) return false;
    const { previewId, confirmation } = ((await body(call)) ?? {}) as Record<string, unknown>;
    if (typeof previewId !== 'string' || (confirmation !== 'confirmed' && confirmation !== 'skipped')) {
      refuse(call, 400, 'invalid', 'That is not a confirmation. Nothing was deleted.');
      return true;
    }
    await inServer(call, server, async (actor, guild) => {
      const started = await clearing.start(actor, previewId as EntityId, confirmation satisfies Confirmation);
      if (!started.ok) return refused(call, actor, guild, started.error);
      json(call, 201, started.value);
    });
    return true;
  };
}
