import type { IncomingMessage } from 'node:http';
import type { AccessError } from '../access/index.ts';
import type { Actor, EntityId } from '../core/index.ts';
import type { GuildView } from '../discord/index.ts';
import type { RolesError, SelfRoleInput, SelfRoles } from '../roles/index.ts';
import { only } from './schedules.ts';

export type SelfRoleDoor = Pick<SelfRoles, 'createSelfRole' | 'updateSelfRole' | 'removeSelfRole' | 'listSelfRoles' | 'repostSelfRole'>;

/** What the routes need from the server they are part of. */
export interface SelfRoleRoutesNeed<Call extends { request: IncomingMessage; url: URL }> {
  roles: SelfRoleDoor;
  json(call: Call, status: number, body: unknown): void;
  refuse(call: Call, status: number, code: string, message: string, details?: object): void;
  notFound(call: Call): void;
  body(call: Call): Promise<unknown>;
  inServer(call: Call, id: string, work: (actor: Actor, guild: GuildView) => Promise<void>, cost?: number): Promise<void>;
}

const statuses: Record<(AccessError | RolesError)['code'], number> = {
  invalid: 400, roleNotGrantable: 400,
  actorMissing: 403, actorOutranked: 403, protectedMember: 403,
  notFound: 404, notInServer: 404,
  botMissing: 409, botOutranked: 409, featureOff: 409, cannotGrant: 409,
  tooMany: 429,
  cannotPost: 502,
  cannotCheck: 503, notWritable: 503,
};

const fields: Record<string, string> = { channelId: 'The channel', text: 'The text', style: 'The style', onePick: 'One pick only', options: 'The choices' };

function why(error: AccessError | RolesError): string {
  switch (error.code) {
    case 'actorMissing': return `You need ${error.capability === 'grantRoles' ? 'Manage Roles' : 'Manage Server'} to do this.`;
    case 'botMissing': return error.capability === 'react' ? 'I need View Channel, Read Message History and Add Reactions in that channel.' : 'I need Manage Roles to give roles.';
    case 'actorOutranked': return 'A chosen role ranks equal to or above your highest role.';
    case 'botOutranked': return 'A chosen role ranks equal to or above mine. Move my role higher first.';
    case 'roleNotGrantable': return 'A chosen role is gone or is managed by an integration.';
    case 'notInServer': case 'notFound': return 'There is nothing here.';
    // Choosing roles acts on no member but the one who chooses, so these do not come up.
    case 'protectedMember': return 'You may not do that.';
    case 'cannotCheck': return 'Discord is not answering, so your permissions could not be checked. Try again shortly.';
    case 'featureOff': return 'Self roles are turned off in this server.';
    case 'invalid': return `${fields[error.field] ?? error.field} ${error.problem}.`;
    case 'tooMany': return `This server already has ${error.limit} such messages. Remove one first.`;
    case 'cannotPost': return error.cause.code === 'forbidden' ? 'I may not post in that channel. I need View Channel, Send Messages and, for reactions, Add Reactions there.'
      // What Discord answers when a message has 20 different reactions already.
      : error.cause.code === 'rejected' && error.cause.discordCode === 30010 ? 'That message has 20 different reactions on it. Give me Manage Messages in its channel, so that I can take off those no longer offered.'
      : error.cause.code === 'rejected' ? `Discord refused the message with code ${error.cause.discordCode}.`
      : error.cause.code === 'notFound' ? 'That channel is gone.' : 'Discord is not answering. Try again shortly.';
    case 'cannotGrant': return 'A role could not be given.';
    case 'notWritable': return 'Nothing can be saved right now. Try again shortly.';
  }
}

const inputKeys = ['channelId', 'text', 'style', 'onePick', 'options'];

/** The dashboard's door to the messages where members choose roles. Who may do what is the roles module's own answer. */
export function createSelfRoleRoutes<Call extends { request: IncomingMessage; url: URL }>({ roles, json, refuse, notFound, body, inServer }: SelfRoleRoutesNeed<Call>) {
  /** Answers with what the module answered, or with why it would not. */
  function reply(call: Call, result: { ok: true; value: unknown } | { ok: false; error: AccessError | RolesError }, status = 200): void {
    if (result.ok) {
      json(call, status, result.value ?? {});
      return;
    }
    const { error } = result;
    if (error.code === 'notFound' || error.code === 'notInServer') {
      notFound(call);
      return;
    }
    refuse(call, statuses[error.code], error.code, `${why(error)} Nothing was saved.`, 'field' in error ? { field: error.field } : {});
  }

  /** `path` is what follows `.../self-roles`. Answers false when there is nothing to do there. */
  return async function route(call: Call, server: string, path: string): Promise<boolean> {
    const method = call.request.method;
    const read = method === 'GET' || method === 'HEAD';
    const [, id, repost] = /^(?:\/([0-9a-z]+)(\/repost)?)?$/.exec(path) ?? [undefined, path];
    const one = id as EntityId;

    if (repost !== undefined) {
      if (method !== 'POST') return false;
      await inServer(call, server, async (actor) => reply(call, await roles.repostSelfRole(actor, one)));
    } else if (path === '' && read) {
      await inServer(call, server, async (actor) => reply(call, await roles.listSelfRoles(actor)));
    } else if ((path === '' && method === 'POST') || (id !== undefined && method === 'PUT')) {
      const input = only(await body(call), ...inputKeys) as SelfRoleInput | null;
      // The roles module judges each part; here they are only named.
      if (input === null) refuse(call, 400, 'invalid', 'That is not a message for choosing roles. Nothing was saved.');
      else await inServer(call, server, async (actor) => {
        if (id === undefined) reply(call, await roles.createSelfRole(actor, input), 201);
        else reply(call, await roles.updateSelfRole(actor, one, input));
      });
    } else if (id !== undefined && method === 'DELETE') {
      await inServer(call, server, async (actor) => reply(call, await roles.removeSelfRole(actor, one)));
    } else return false;
    return true;
  };
}
