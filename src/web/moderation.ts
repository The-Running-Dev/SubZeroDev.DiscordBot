import type { IncomingMessage } from 'node:http';
import { type Access, type AccessError, needed } from '../access/index.ts';
import { type Actor, type ChannelId, type EntityId, parseSnowflake, type UserId } from '../core/index.ts';
import type { GuildView } from '../discord/index.ts';
import { longestReason, longestSlowModeSeconds, type Moderation, type ModerationError } from '../moderation/index.ts';
import { list, only } from './schedules.ts';

export type ModeratingDoor = Pick<Moderation, 'timeout' | 'removeTimeout' | 'kick' | 'ban' | 'setSlowMode' | 'warn' | 'voidWarning' | 'applyDue' | 'dismissDue' | 'history'>;

/** What the routes need from the server they are part of. */
export interface ModerationRoutesNeed<Call extends { request: IncomingMessage; url: URL }> {
  moderation: ModeratingDoor;
  access: Pick<Access, 'botLacks' | 'check'>;
  json(call: Call, status: number, body: unknown): void;
  refuse(call: Call, status: number, code: string, message: string, details?: object): void;
  notFound(call: Call): void;
  unavailable(call: Call): void;
  body(call: Call): Promise<unknown>;
  inServer(call: Call, id: string, work: (actor: Actor, guild: GuildView) => Promise<void>, cost?: number): Promise<void>;
}

const statuses: Record<(AccessError | ModerationError)['code'], number> = {
  invalidDuration: 400, reasonTooLong: 400, unsupportedChannel: 400,
  actorMissing: 403, actorOutranked: 403, protectedMember: 403, roleNotGrantable: 403,
  notFound: 404, notInServer: 404,
  botMissing: 409, botOutranked: 409, featureOff: 409, notTimedOut: 409, notWarning: 409, alreadyBanned: 409, notDue: 409,
  notApplied: 502,
  cannotCheck: 503, notWritable: 503,
};

const notARequest = 'That is not something I can do. Nothing was done.';

/** The dashboard's door to moderation. Who may do what is the moderation module's own answer, as it is for the commands. */
export function createModerationRoutes<Call extends { request: IncomingMessage; url: URL }>({ moderation, access, json, refuse, notFound, unavailable, body, inServer }: ModerationRoutesNeed<Call>) {
  function why(actor: Actor, guild: GuildView, error: AccessError | ModerationError, channel?: ChannelId): string {
    const kind = channel === undefined ? undefined : guild.channels.get(channel)?.kind;
    const there = channel === undefined ? '' : ` in ${guild.channels.get(channel)?.name ?? 'that channel'}`;
    switch (error.code) {
      case 'actorMissing': if (error.capability === 'viewHistory') return 'You need one of Timeout Members, Kick Members, Ban Members or Manage Server to see the history.';
        return `You need ${list(needed(error.capability, kind))}${there}. Nothing was done.`;
      case 'botMissing': return `I need ${list(access.botLacks(actor.guildId, error.capability, channel))}${there}. Nothing was done.`;
      case 'notInServer': return 'You are not in this server. Nothing was done.';
      case 'cannotCheck': return 'Discord is not answering, so your permissions could not be checked. Nothing was done. Try again shortly.';
      case 'protectedMember': return 'This cannot be used on the server owner, on me or on yourself. Nothing was done.';
      case 'roleNotGrantable': return 'That role cannot be given. Nothing was done.';
      case 'actorOutranked': return 'That member ranks equal to or above you. Nothing was done.';
      case 'botOutranked': return 'That member ranks equal to or above me, so I cannot do that until my role is moved higher. Nothing was done.';
      case 'featureOff': return 'Moderation is turned off in this server. Nothing was done.';
      case 'invalidDuration': return channel === undefined
        ? 'A timeout can be up to 28 days. Nothing was done.'
        : `Slow mode takes 0 to ${longestSlowModeSeconds.toLocaleString('en-US')} seconds; 0 turns it off. Nothing was changed.`;
      case 'reasonTooLong': return `A reason can have at most ${longestReason} characters. Nothing was done.`;
      case 'notTimedOut': return 'That member has no timeout. Nothing was done.';
      case 'alreadyBanned': return 'That user is already banned, and not by the bot, so a ban of its own could later lift that one. Nothing was changed. Lift it in Discord first.';
      case 'notWarning': return 'Only a warning can be voided. Nothing was changed.';
      case 'notDue': return 'No such punishment is waiting in this server. Nothing was done.';
      case 'unsupportedChannel': return 'Slow mode can be set on text, voice, stage, forum and media channels. Nothing was changed.';
      case 'notFound': return 'That member is not in this server. Nothing was done.';
      case 'notApplied': return error.cause.code === 'unavailable' && error.cause.mayHaveHappened
        ? 'Discord did not answer, so this may or may not have been done. Look before you repeat it.'
        : error.cause.code === 'forbidden'
          ? 'Discord would not let me do that. Nothing was changed.'
          : error.cause.code === 'refusalsPaused'
            ? `Discord refused many of the bot's requests, so it is making none until ${new Date(error.cause.until).toISOString().slice(11, 16)} UTC. Nothing was changed. Try again then.`
            : error.cause.code === 'tooBusy'
              ? 'The bot has too much waiting to send. Nothing was changed. Try again shortly.'
              : 'Discord did not do it. Nothing was changed.';
      case 'notWritable': return 'I cannot save anything right now, so nothing was done. Try again shortly.';
    }
  }

  function reply(call: Call, actor: Actor, guild: GuildView, result: { ok: true; value: unknown } | { ok: false; error: AccessError | ModerationError }, channel?: ChannelId): void {
    if (result.ok) {
      json(call, 200, result.value);
      return;
    }
    const { error } = result;
    if (error.code === 'notInServer') notFound(call);
    else refuse(call, statuses[error.code], error.code, why(actor, guild, error, channel));
  }

  return {
    /** `POST .../members/:member/:what`. */
    async member(call: Call, server: string, member: string, what: 'warn' | 'timeout' | 'untimeout' | 'kick' | 'ban'): Promise<void> {
      const given = only(await body(call), 'reason', ...(what === 'timeout' || what === 'ban' ? ['durationMs'] : []));
      const reason = given?.reason ?? '';
      const who = parseSnowflake(member) as UserId | null;
      if (given === null || typeof reason !== 'string') return refuse(call, 400, 'invalid', notARequest);
      if (who === null) return notFound(call);
      const durationMs = typeof given.durationMs === 'number' ? given.durationMs : Number.NaN;
      // Both the member and the person asking are fetched from Discord.
      await inServer(call, server, async (actor, guild) => {
        if (what !== 'ban') {
          return reply(call, actor, guild, await (what === 'warn' ? moderation.warn(actor, who, reason.trim())
            : what === 'timeout' ? moderation.timeout(actor, who, durationMs, reason.trim())
            : what === 'untimeout' ? moderation.removeTimeout(actor, who, reason.trim()) : moderation.kick(actor, who, reason.trim())));
        }
        // No duration bans for good.
        const banned = await moderation.ban(actor, who, given.durationMs === undefined ? null : durationMs, reason.trim());
        if (!banned.ok && banned.error.code === 'invalidDuration') {
          return refuse(call, 400, 'invalidDuration', 'A temporary ban is from 1 minute to 5 years (1826 days). Nothing was done.');
        }
        reply(call, actor, guild, banned);
      }, 2);
    },

    /** `GET .../history?member=&after=`. */
    async history(call: Call, server: string): Promise<void> {
      const member = call.url.searchParams.get('member') ?? '';
      const after = call.url.searchParams.get('after') ?? undefined;
      const who = member === '' ? null : parseSnowflake(member) as UserId | null;
      if (member !== '' && who === null) return notFound(call);
      await inServer(call, server, async (actor, guild) => reply(call, actor, guild,
        await moderation.history(actor, who === null ? {} : { member: who }, after === undefined ? {} : { after })));
    },

    /** `POST .../warnings/:id/void`. */
    async voidWarning(call: Call, server: string, warning: string): Promise<void> {
      if (only(await body(call)) === null) return refuse(call, 400, 'invalid', notARequest);
      await inServer(call, server, async (actor, guild) => {
        const voided = await moderation.voidWarning(actor, warning as EntityId);
        if (!voided.ok && voided.error.code === 'notFound') return refuse(call, 404, 'notFound', 'I cannot find that warning in this server. Nothing was changed.');
        reply(call, actor, guild, voided);
      }, 2);
    },

    /** `POST .../punishments/:id/apply` and `/dismiss`. */
    async punishment(call: Call, server: string, id: string, what: 'apply' | 'dismiss'): Promise<void> {
      if (only(await body(call)) === null) return refuse(call, 400, 'invalid', notARequest);
      await inServer(call, server, async (actor, guild) => reply(call, actor, guild,
        await (what === 'apply' ? moderation.applyDue(actor, id as EntityId) : moderation.dismissDue(actor, id as EntityId))), 2);
    },

    /** `PUT .../channels/:channel/slow-mode`. */
    async slowMode(call: Call, server: string, channel: string): Promise<void> {
      const given = only(await body(call), 'seconds');
      const id = parseSnowflake(channel) as ChannelId | null;
      if (typeof given?.seconds !== 'number') return refuse(call, 400, 'invalid', notARequest);
      if (id === null) return notFound(call);
      const seconds = given.seconds;
      await inServer(call, server, async (actor, guild) => {
        // A channel the person cannot see must look like one that does not exist.
        const seen = await access.check(actor, 'viewServer', id);
        if (!seen.ok) return seen.error.code === 'cannotCheck' ? unavailable(call) : notFound(call);
        reply(call, actor, guild, await moderation.setSlowMode(actor, id, seconds), id);
      });
    },
  };
}
