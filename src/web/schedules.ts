import type { IncomingMessage } from 'node:http';
import { type Access, type AccessError, type DiscordPermission, needed } from '../access/index.ts';
import { type Actor, type ChannelId, type EntityId, parseSnowflake } from '../core/index.ts';
import type { GuildView } from '../discord/index.ts';
import type { ScheduleError, ScheduleInput, Schedules } from '../schedules/index.ts';

export type SchedulingDoor = Pick<Schedules, 'preview' | 'create' | 'update' | 'setPaused' | 'remove' | 'list'>;

/** What the routes need from the server they are part of. */
export interface ScheduleRoutesNeed<Call extends { request: IncomingMessage; url: URL }> {
  schedules: SchedulingDoor;
  access: Pick<Access, 'botLacks'>;
  json(call: Call, status: number, body: unknown): void;
  refuse(call: Call, status: number, code: string, message: string, details?: object): void;
  notFound(call: Call): void;
  body(call: Call): Promise<unknown>;
  inServer(call: Call, id: string, work: (actor: Actor, guild: GuildView) => Promise<void>, cost?: number): Promise<void>;
}

const permissionNames: Record<DiscordPermission, string> = {
  manageServer: 'Manage Server', manageMessages: 'Manage Messages', viewChannel: 'View Channel',
  readMessageHistory: 'Read Message History', manageThreads: 'Manage Threads', connect: 'Connect', manageChannels: 'Manage Channels', timeoutMembers: 'Timeout Members', kickMembers: 'Kick Members', banMembers: 'Ban Members', manageRoles: 'Manage Roles', addReactions: 'Add Reactions', sendMessages: 'Send Messages', attachFiles: 'Attach Files',
};
export const list = (permissions: DiscordPermission[]): string => permissions.map((p) => permissionNames[p]).join(', ').replace(/, ([^,]*)$/, ' and $1');

const statuses: Record<(AccessError | ScheduleError)['code'], number> = {
  invalid: 400, unsupportedChannel: 400,
  actorMissing: 403, actorOutranked: 403, protectedMember: 403, roleNotGrantable: 403,
  notFound: 404, notInServer: 404,
  botMissing: 409, botOutranked: 409, featureOff: 409,
  tooMany: 429,
  cannotCheck: 503, notWritable: 503,
};

const invalid = {
  targets: 'Choose between 1 and 100 channels.',
  age: 'The age has to be from 1 to 3650 days.',
  hours: 'A clear can repeat every 1 to 8760 hours.',
  days: 'Choose at least one day.',
  time: 'Write the time from 00:00 to 23:59.',
};

/** Exactly these keys, or null: what is read in part would be saved as something else than was asked for. */
export function only(given: unknown, ...keys: string[]): Record<string, unknown> | null {
  if (typeof given !== 'object' || given === null || Array.isArray(given)) return null;
  return Object.keys(given).some((key) => !keys.includes(key)) ? null : (given as Record<string, unknown>);
}

function readWhat(given: unknown): ScheduleInput['what'] | null {
  const what = only(given, 'kind', 'ageMs');
  if (what?.kind === 'wipe' && what.ageMs === undefined) return { kind: 'wipe' };
  return what?.kind === 'olderThan' && typeof what.ageMs === 'number' ? { kind: 'olderThan', ageMs: what.ageMs } : null;
}

function readRepeat(given: unknown): ScheduleInput['repeat'] | null {
  const repeat = only(given, 'kind', 'hours', 'days', 'time');
  if (repeat?.kind === 'everyHours' && typeof repeat.hours === 'number' && repeat.days === undefined && repeat.time === undefined) return { kind: 'everyHours', hours: repeat.hours };
  const { days, time } = repeat ?? {};
  if (repeat?.kind !== 'weekly' || repeat.hours !== undefined || typeof time !== 'string') return null;
  if (!Array.isArray(days) || !days.every((day) => Number.isInteger(day) && day >= 0 && day <= 6)) return null;
  return { kind: 'weekly', days: [...new Set(days as (0 | 1 | 2 | 3 | 4 | 5 | 6)[])].sort(), time };
}

/** What a request asks to be saved, or null when it is not that. The schedules module judges whether it makes sense. */
function readInput(given: Record<string, unknown> | null): ScheduleInput | null {
  if (given === null || !Array.isArray(given.targets) || typeof given.keepPinned !== 'boolean') return null;
  const ids = given.targets.map((id) => (typeof id === 'string' ? parseSnowflake(id) : null));
  const what = readWhat(given.what);
  const repeat = readRepeat(given.repeat);
  if (ids.includes(null) || what === null || repeat === null) return null;
  return { targets: [...new Set(ids)] as string[] as ChannelId[], what, keepPinned: given.keepPinned, repeat };
}

const inputKeys = ['targets', 'what', 'keepPinned', 'repeat'];
const notARequest = 'That is not a repeating clear. Nothing was saved.';

/** The dashboard's door to schedules. Who may do what is the schedules module's own answer, as it is for the command. */
export function createScheduleRoutes<Call extends { request: IncomingMessage; url: URL }>({ schedules, access, json, refuse, notFound, body, inServer }: ScheduleRoutesNeed<Call>) {
  function why(actor: Actor, guild: GuildView, error: AccessError | ScheduleError): string {
    const id = 'channelId' in error ? error.channelId : undefined;
    const there = id === undefined ? 'there' : `in ${guild.channels.get(id)?.name ?? 'a channel'}`;
    switch (error.code) {
      case 'actorMissing':
        // The channel is not named: it may be one the person cannot see.
        return error.capability === 'manageSettings' ? 'You need Manage Server to set up or change repeating clears.' : `You need ${list(needed(error.capability, id === undefined ? undefined : guild.channels.get(id)?.kind))} in every channel it covers.`;
      case 'botMissing': return `I need ${list(access.botLacks(actor.guildId, error.capability, id))} ${there}.`;
      case 'notInServer': return 'You are not in this server.';
      // Schedules act on no member, so these do not come up.
      case 'actorOutranked': case 'botOutranked': case 'protectedMember': case 'roleNotGrantable': return 'You may not do that.';
      case 'cannotCheck': return 'Discord is not answering, so your permissions could not be checked. Try again shortly.';
      case 'unsupportedChannel': return 'Choose text or announcement channels, forums, voice channels or categories.';
      case 'invalid': return invalid[error.field];
      case 'tooMany': return `This server already has ${error.limit} schedules. Remove one first.`;
      case 'notFound': return 'There is nothing here.';
      case 'featureOff': return 'Clearing is turned off in this server.';
      case 'notWritable': return 'Nothing can be saved right now. Try again shortly.';
    }
  }

  /** Answers with what the module answered, or with why it would not. */
  function reply(call: Call, actor: Actor, guild: GuildView, result: { ok: true; value: unknown } | { ok: false; error: AccessError | ScheduleError }, status = 200): void {
    if (result.ok) {
      json(call, status, result.value ?? {});
      return;
    }
    const { error } = result;
    if (error.code === 'notFound' || error.code === 'notInServer') {
      notFound(call);
      return;
    }
    refuse(call, statuses[error.code], error.code, `${why(actor, guild, error)} Nothing was saved.`, 'field' in error ? { field: error.field } : {});
  }

  /** `path` is what follows `.../schedules`. Answers false when there is nothing to do there. */
  return async function route(call: Call, server: string, path: string): Promise<boolean> {
    const method = call.request.method;
    const read = method === 'GET' || method === 'HEAD';
    const [, id, action] = /^(?:\/([^/]+)(?:\/(pause|resume))?)?$/.exec(path) ?? [undefined, path];
    const one = id as EntityId;

    if (path === '' && read) {
      await inServer(call, server, async (actor, guild) => reply(call, actor, guild, await schedules.list(actor)));
    } else if (path === '/preview' && method === 'POST') {
      // `id` names the schedule that is to be changed.
      const given = only(await body(call), ...inputKeys, 'id');
      const input = readInput(given);
      if (input === null || (given?.id !== undefined && typeof given.id !== 'string')) refuse(call, 400, 'invalid', notARequest);
      // Each channel named is about one more question for Discord.
      else await inServer(call, server, async (actor, guild) => reply(call, actor, guild, await schedules.preview(actor, input, given?.id as EntityId | undefined)), Math.max(1, input.targets.length));
    } else if ((path === '' && method === 'POST') || (id !== undefined && action === undefined && method === 'PUT')) {
      const given = only(await body(call), ...inputKeys, 'confirmed');
      const input = readInput(given);
      if (input === null || given?.confirmed !== true) refuse(call, 400, 'invalid', notARequest);
      else await inServer(call, server, async (actor, guild) => {
        if (id === undefined) reply(call, actor, guild, await schedules.create(actor, input, true), 201);
        else reply(call, actor, guild, await schedules.update(actor, one, input, true));
      }, Math.max(1, input.targets.length));
    } else if (action !== undefined && method === 'POST') {
      await inServer(call, server, async (actor, guild) => reply(call, actor, guild, await schedules.setPaused(actor, one, action === 'pause')));
    } else if (id !== undefined && action === undefined && method === 'DELETE') {
      await inServer(call, server, async (actor, guild) => reply(call, actor, guild, await schedules.remove(actor, one)));
    } else return false;
    return true;
  };
}
