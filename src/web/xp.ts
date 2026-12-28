import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AccessError } from '../access/index.ts';
import { type Actor, parseSnowflake, type UserId } from '../core/index.ts';
import type { GuildView } from '../discord/index.ts';
import type { Levels, LevelsError } from '../levels/index.ts';
import { only } from './schedules.ts';

interface XpRouteNeed<Call> {
  levels: Pick<Levels, 'adjustXp'>;
  json(call: { response: ServerResponse }, status: number, value: unknown): void;
  refuse(call: Call, status: number, error: string, message: string): void;
  notFound(call: Call): void;
  body(call: Call): Promise<unknown>;
  inServer(call: Call, server: string, work: (actor: Actor, guild: GuildView) => Promise<void>, cost?: number): Promise<void>;
}

const statuses: Record<Exclude<(AccessError | LevelsError)['code'], 'notInServer'>, number> = {
  invalid: 400, actorMissing: 403, actorOutranked: 403, protectedMember: 403, botMissing: 409, botOutranked: 409,
  roleNotGrantable: 409, featureOff: 409, cannotCheck: 503, notWritable: 503,
};

function why(error: Exclude<AccessError | LevelsError, { code: 'notInServer' }>): string {
  switch (error.code) {
    case 'actorMissing': return error.capability === 'grantRoles'
      ? 'This would give a reward role, so you need Manage Roles. Nothing was changed.'
      : 'You need Manage Server. Nothing was changed.';
    case 'botMissing': return 'This would give a reward role, and I do not have Manage Roles. Nothing was changed.';
    case 'actorOutranked': return 'The member, or a reward role this would give, ranks equal to or above your highest role. Nothing was changed.';
    case 'botOutranked': return 'A reward role this would give ranks equal to or above mine. Move my role higher first. Nothing was changed.';
    case 'protectedMember': return 'Only the server owner can correct their own XP, and I earn none. Nothing was changed.';
    case 'roleNotGrantable': return 'A reward role this would give is gone or is managed by an integration. Nothing was changed.';
    case 'featureOff': return 'Levels are turned off in this server. Nothing was changed.';
    case 'cannotCheck': return 'Discord is not answering, so this could not be checked. Nothing was changed. Try again shortly.';
    case 'invalid': return `The ${error.field} ${error.problem}. Nothing was changed.`;
    case 'notWritable': return 'I cannot save anything right now, so nothing was changed. Try again shortly.';
  }
}

/** The dashboard's door to XP corrections: `POST .../members/:member/xp`. The levels module judges, as it does for the command. */
export function createXpRoute<Call extends { request: IncomingMessage; response: ServerResponse }>({ levels, json, refuse, notFound, body, inServer }: XpRouteNeed<Call>) {
  return async (call: Call, server: string, member: string): Promise<void> => {
    const given = only(await body(call), 'change', 'reason');
    const reason = given?.reason ?? '';
    const change = given?.change;
    if (typeof change !== 'number' || typeof reason !== 'string') return refuse(call, 400, 'invalid', 'That is not something I can do. Nothing was changed.');
    const who = parseSnowflake(member) as UserId | null;
    if (who === null) return notFound(call);
    // Both the member and the person asking are fetched from Discord.
    await inServer(call, server, async (actor) => {
      const corrected = await levels.adjustXp(actor, who, change, reason.trim());
      if (corrected.ok) return json(call, 200, corrected.value);
      if (corrected.error.code === 'notInServer') return notFound(call);
      refuse(call, statuses[corrected.error.code], corrected.error.code, why(corrected.error));
    }, 2);
  };
}
