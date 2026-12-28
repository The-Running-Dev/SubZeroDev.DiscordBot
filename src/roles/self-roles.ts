import type { Access, AccessError } from '../access/index.ts';
import { type Actor, type ChannelId, type EntityId, fail, type GuildId, type Log, type MessageId, newEntityId, ok, parseSnowflake, type Result, type RoleId, type UserId } from '../core/index.ts';
import type { DiscordClient, DiscordError, DiscordEvents, OutgoingMessage } from '../discord/index.ts';
import type { Settings } from '../settings/index.ts';
import { isNotWritable, type SelfRoleRow, type Store, type Tx } from '../store/index.ts';

export const mostSelfRoleMessages = 50;
export const mostSelfRoleOptions = 25;
/** What Discord takes of different reactions on one message. */
export const mostReactionOptions = 20;
export const longestSelfRoleText = 1500;
/** What Discord takes on a button. */
export const longestLabel = 80;
/** What Discord takes in one message. */
const longestMessage = 2000;

export interface SelfRoleInput {
  channelId: ChannelId; text: string; style: 'buttons' | 'menu' | 'reactions'; onePick: boolean;
  options: { roleId: RoleId; label: string; emoji: string | null }[];
}
export interface SelfRoleView extends SelfRoleInput { id: EntityId; messageId: MessageId | null; missing: boolean }

export type RolesError = { module: 'roles' } & (
  | { code: 'featureOff' } | { code: 'invalid'; field: string; problem: string } | { code: 'tooMany'; limit: number }
  | { code: 'notFound' } | { code: 'cannotPost'; cause: DiscordError } | { code: 'cannotGrant'; roleId: RoleId } | { code: 'notWritable' });

type Answer<T> = Promise<Result<T, AccessError | RolesError>>;

/** The messages where members choose roles. */
export interface SelfRoles {
  /** A press of a button, or what a member picked in a menu. `optionIds` are the roles. */
  onChoice(guild: GuildId, user: UserId, messageId: MessageId, optionIds: string[]): Promise<Result<{ added: RoleId[]; removed: RoleId[] }, RolesError>>;
  /** A reaction put on a message, or taken off it. One that offers nothing is left alone. */
  onReaction(e: DiscordEvents['reactionChanged']): Promise<void>;
  onMessagesDeleted(guild: GuildId, channel: ChannelId, ids: MessageId[]): void;
  createSelfRole(actor: Actor, input: SelfRoleInput): Answer<SelfRoleView>;
  updateSelfRole(actor: Actor, id: EntityId, input: SelfRoleInput): Answer<SelfRoleView>;
  removeSelfRole(actor: Actor, id: EntityId): Answer<void>;
  /** Posts a message that is missing again. One that is there is left alone. */
  repostSelfRole(actor: Actor, id: EntityId): Answer<SelfRoleView>;
  listSelfRoles(actor: Actor): Promise<Result<SelfRoleView[], AccessError>>;
  /** How many of these messages are posted in the channel. */
  countIn(guild: GuildId, channel: ChannelId): number;
  channelReplaced(tx: Tx, guild: GuildId, from: ChannelId, to: ChannelId): void;
}

const error = <C extends RolesError['code']>(code: C) => ({ module: 'roles', code } as const);
const invalid = (field: string, problem: string) => fail({ ...error('invalid'), field, problem });

const oneEmoji = /^\p{RGI_Emoji}$/v;

/**
 * One character such as 🎮, or a server's own as `<:name:id>`. Symbols such as ❤ are often typed without
 * the mark that makes them emoji; those below U+2600, such as the copyright sign, are text without it.
 */
const isEmoji = (value: string): boolean => /^<a?:\w{2,32}:\d{17,20}>$/.test(value)
  || oneEmoji.test(value)
  || (value.codePointAt(0)! >= 0x2600 && oneEmoji.test(`${value}\uFE0F`));

/** The same emoji, however it was typed or renamed. */
const emojiKey = (emoji: string): string => /^<a?:[^:]*:(\d+)>$/.exec(emoji)?.[1] ?? emoji.replaceAll('\uFE0F', '');

/** With reactions there are no buttons to carry the labels, so the message lists them. */
const reactionText = (text: string, options: SelfRoleInput['options']): string => `${text}\n\n${options.map((o) => `${o.emoji} ${o.label}`).join('\n')}`;

/** What is sent by a browser may be anything, whatever its type says. */
function readInput(input: SelfRoleInput): Result<SelfRoleInput, Extract<RolesError, { code: 'invalid' }>> {
  const { channelId, text, style, onePick, options } = input as { [K in keyof SelfRoleInput]: unknown };
  const channel = typeof channelId === 'string' ? parseSnowflake(channelId) : null;
  if (channel === null) return invalid('channelId', 'is not a channel');
  if (typeof text !== 'string' || text.trim() === '') return invalid('text', 'has to be written');
  if (text.length > longestSelfRoleText) return invalid('text', `can be at most ${longestSelfRoleText} characters`);
  if (style !== 'buttons' && style !== 'menu' && style !== 'reactions') return invalid('style', 'is buttons, a menu or reactions');
  if (typeof onePick !== 'boolean') return invalid('onePick', 'is yes or no');
  if (!Array.isArray(options) || options.length === 0) return invalid('options', 'need at least one role');
  const most = style === 'reactions' ? mostReactionOptions : mostSelfRoleOptions;
  if (options.length > most) return invalid('options', `can be at most ${most}`);
  const read: SelfRoleInput['options'] = [];
  for (const option of options as unknown[]) {
    const { roleId, label, emoji } = (typeof option === 'object' && option !== null ? option : {}) as Record<string, unknown>;
    const role = typeof roleId === 'string' ? parseSnowflake(roleId) : null;
    if (role === null) return invalid('options', 'each need a role');
    const name = typeof label === 'string' ? label.trim() : '';
    if (name === '' || name.length > longestLabel) return invalid('options', `each need a label of at most ${longestLabel} characters`);
    if (emoji !== null && (typeof emoji !== 'string' || !isEmoji(emoji))) return invalid('options', 'have an emoji that is not one');
    if (read.some((o) => o.roleId === role)) return invalid('options', 'name the same role twice');
    if (style === 'reactions') {
      if (emoji === null) return invalid('options', 'each need an emoji to react with');
      if (read.some((o) => emojiKey(o.emoji!) === emojiKey(emoji))) return invalid('options', 'use the same emoji twice');
    }
    read.push({ roleId: role, label: name, emoji });
  }
  if (style === 'reactions' && reactionText(text, read).length > longestMessage) return invalid('text', `and the role names together can be at most ${longestMessage} characters`);
  return ok({ channelId: channel as ChannelId, text, style, onePick, options: read });
}

function messageFor({ text, style, onePick, options }: SelfRoleRow): OutgoingMessage {
  if (style === 'reactions') return { text: reactionText(text, options) };
  const choices = options.map(({ roleId, label, emoji }) => ({ id: style === 'menu' ? roleId : `selfrole:${roleId}`, label, ...(emoji === null ? {} : { emoji }) }));
  return { text, choices, ...(style === 'menu' ? { menu: { id: 'selfrole', one: onePick } } : {}) };
}

const view = ({ guildId: _, ...row }: SelfRoleRow): SelfRoleView => ({ ...row, missing: row.missing || row.messageId === null });

const audit = 'Self role message';

export function createSelfRoles({ access, discord, settings, store, log, failed }: {
  access: Pick<Access, 'botCanGrant' | 'botLacks' | 'check' | 'checkGrantable'>; discord: Pick<DiscordClient, 'guild' | 'requests' | 'serverTime' | 'fetchMember' | 'applicationId'>;
  settings: Pick<Settings, 'read'>; store: Store; log: Log;
  /** A role that could not be given or taken, for the server's log. */
  failed(guild: GuildId, member: UserId, role: RoleId, cause: AccessError | DiscordError): void;
}): SelfRoles {
  /** What is being done for each member and to each message, so that two at once take turns. */
  const turns = new Map<string, Promise<unknown>>();
  function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
    const mine = (turns.get(key) ?? Promise.resolve()).then(work);
    const done: Promise<void> = mine.then(() => undefined, () => undefined).then(() => {
      if (turns.get(key) === done) turns.delete(key);
    });
    turns.set(key, done);
    return mine;
  }

  function save<T>(work: (tx: Tx) => T): Result<T, Extract<RolesError, { code: 'notWritable' }>> {
    try {
      return ok(store.transaction(work));
    } catch (problem) {
      if (!isNotWritable(problem)) throw problem;
      log('error', 'roles.notSaved', { problem: String(problem) });
      return fail(error('notWritable'));
    }
  }

  const find = (guild: GuildId, id: EntityId): SelfRoleRow | null => store.read((tx) => tx.selfRoles.get(guild, id));
  const off = (guild: GuildId): boolean => !settings.read(guild, 'selfRoles').enabled;
  const requests = (guild: GuildId) => discord.requests(guild, 'interactive', 'selfRoles');

  function takesMessages(guild: GuildId, channel: ChannelId): boolean {
    const kind = discord.guild(guild)?.channels.get(channel)?.kind;
    return kind === 'text' || kind === 'announcement' || kind === 'voice';
  }
  const noChannel = () => invalid('channelId', 'is not a channel of this server that takes messages');

  /** Whether the bot may take other people's reactions off there, from memory. */
  const mayTidy = (guild: GuildId, channel: ChannelId): boolean => !access.botLacks(guild, 'clearInPlace', channel).includes('manageMessages');
  /** One pick with reactions means taking the member's earlier one off, so it is not offered where that is not allowed. */
  const cannotTidy = ({ style, onePick, channelId }: SelfRoleInput, guild: GuildId): boolean => style === 'reactions' && onePick && !mayTidy(guild, channelId);
  const untidy = () => invalid('onePick', 'with reactions needs me to have Manage Messages in that channel');

  /** The input read, once the person may change the settings and hand out every role it names. */
  async function allowed(actor: Actor, input: SelfRoleInput): Promise<Result<SelfRoleInput, AccessError | RolesError>> {
    const manage = await access.check(actor, 'manageSettings');
    if (!manage.ok) return manage;
    if (off(actor.guildId)) return fail(error('featureOff'));
    const read = readInput(input);
    if (!read.ok) return read;
    const may = await access.checkGrantable(actor, read.value.options.map((o) => o.roleId));
    return may.ok ? read : may;
  }

  /** The bot's own reactions, in the order of the options. On a failure those already added are told. */
  async function react(guild: GuildId, channel: ChannelId, message: MessageId, emojis: string[]): Promise<{ added: string[]; cause: DiscordError | null }> {
    const added: string[] = [];
    for (const emoji of emojis) {
      const done = await requests(guild).react(channel, message, emoji);
      if (!done.ok) return { added, cause: done.error };
      added.push(emoji);
    }
    return { added, cause: null };
  }
  async function unreact(guild: GuildId, channel: ChannelId, message: MessageId, emojis: string[]): Promise<void> {
    const self = discord.applicationId() as string as UserId;
    for (const emoji of emojis) {
      const done = await requests(guild).removeReaction(channel, message, emoji, self);
      if (!done.ok) log('warn', 'roles.reactionLeft', { guild, code: done.error.code });
    }
  }
  /** Takes off what is no longer offered: everyone's where the bot may, else only its own. */
  async function withdraw(guild: GuildId, channel: ChannelId, message: MessageId, emojis: string[]): Promise<void> {
    if (!mayTidy(guild, channel)) return unreact(guild, channel, message, emojis);
    for (const emoji of emojis) {
      const done = await requests(guild).removeEmoji(channel, message, emoji);
      if (!done.ok) log('warn', 'roles.reactionLeft', { guild, code: done.error.code });
    }
  }
  const emojisOf = ({ style, options }: SelfRoleRow): string[] => (style === 'reactions' ? options.map((o) => o.emoji!) : []);

  /** Posts the message and saves where it is. Takes down the one it replaces. */
  async function postAnew(row: SelfRoleRow, before: SelfRoleRow): Answer<SelfRoleView> {
    const posted = await requests(row.guildId).post(row.channelId, messageFor(row));
    if (!posted.ok) return fail({ ...error('cannotPost'), cause: posted.error });
    const reacted = await react(row.guildId, row.channelId, posted.value, emojisOf(row));
    if (reacted.cause) {
      // A message that offers only some of its roles must not stay.
      await requests(row.guildId).deleteMessage(row.channelId, posted.value, audit);
      return fail({ ...error('cannotPost'), cause: reacted.cause });
    }
    const next = { ...row, messageId: posted.value, missing: false };
    const saved = save((tx) => {
      // The channel may have been recreated while the message was being posted. A new message's record
      // was then moved on; a moved message's record does not name where it is going yet.
      const now = before.channelId === row.channelId ? tx.selfRoles.get(row.guildId, row.id) : null;
      if (now) next.channelId = now.channelId;
      next.missing = next.channelId !== row.channelId || !takesMessages(row.guildId, row.channelId);
      tx.selfRoles.update(next);
    });
    const spare = saved.ok ? (before.missing ? null : before.messageId) : posted.value;
    const where = saved.ok ? before.channelId : row.channelId;
    // What is left behind if this fails offers nothing: a press on it finds no message of the bot's.
    if (spare !== null) await requests(row.guildId).deleteMessage(where, spare, audit);
    return saved.ok ? ok(view(next)) : saved;
  }

  async function change(guild: GuildId, user: UserId, removed: RoleId[], added: RoleId[]): Promise<Result<{ added: RoleId[]; removed: RoleId[] }, RolesError>> {
    // Asked first of what the bot remembers, so that nothing is taken when what was wanted cannot be given.
    for (const role of [...removed, ...added]) {
      const may = access.botCanGrant(guild, role);
      if (may.ok) continue;
      failed(guild, user, role, may.error);
      return fail({ ...error('cannotGrant'), roleId: role });
    }
    // Taken away first: with one pick, a failure must not leave two.
    const taken: RoleId[] = [];
    for (const [roles, how] of [[removed, 'removeRole'], [added, 'addRole']] as const) {
      for (const role of roles) {
        const changed = await requests(guild)[how](user, role, 'Chosen by the member');
        if (changed.ok) {
          if (how === 'removeRole') taken.push(role);
          continue;
        }
        failed(guild, user, role, changed.error);
        // What was taken to make room is given back, but not when the role may have been given after all:
        // that would leave two.
        const perhaps = changed.error.code === 'unavailable' && changed.error.mayHaveHappened;
        if (how === 'addRole' && !perhaps) {
          for (const back of taken) {
            const given = await requests(guild).addRole(user, back, 'Given back after a failed change');
            if (!given.ok) failed(guild, user, back, given.error);
          }
        }
        return fail({ ...error('cannotGrant'), roleId: role });
      }
    }
    return ok({ added, removed });
  }

  return {
    onReaction({ guildId: guild, channelId, messageId, userId: user, emoji, added: put }) {
      return inTurn(`member ${guild} ${user}`, async () => {
        if (off(guild)) return;
        const row = store.read((tx) => tx.selfRoles.byMessage(guild, messageId));
        if (row?.style !== 'reactions') return;
        const picked = row.options.find((o) => emojiKey(o.emoji!) === emojiKey(emoji));
        if (!picked) return;
        const member = await discord.fetchMember(guild, user);
        if (!member.ok) return failed(guild, user, picked.roleId, member.error);
        const held = new Set(member.value.roleIds);
        const others = put && row.onePick ? row.options.filter((o) => o !== picked && held.has(o.roleId)) : [];
        const removed = put ? others.map((o) => o.roleId) : held.has(picked.roleId) ? [picked.roleId] : [];
        const added = put && !held.has(picked.roleId) ? [picked.roleId] : [];
        const changed = await change(guild, user, removed, added);
        // Only once the roles have changed: taking a reaction off is told back as the member doing it.
        if (!changed.ok) return;
        // A refusal counts towards a pause of the whole server, so where the bot may not, it does not ask.
        if (others.length > 0 && !mayTidy(guild, channelId)) return log('warn', 'roles.reactionLeft', { guild, code: 'forbidden' });
        for (const other of others) {
          const cleared = await requests(guild).removeReaction(channelId, messageId, other.emoji!, user);
          if (!cleared.ok) log('warn', 'roles.reactionLeft', { guild, code: cleared.error.code });
        }
      });
    },

    onChoice(guild, user, messageId, optionIds) {
      return inTurn(`member ${guild} ${user}`, async () => {
        if (off(guild)) return fail(error('featureOff'));
        const row = store.read((tx) => tx.selfRoles.byMessage(guild, messageId));
        if (!row || row.style === 'reactions') return fail(error('notFound'));
        const offered = row.options.map((o) => o.roleId);
        const chosen = offered.filter((role) => optionIds.includes(role));
        // A message that was changed a moment ago may still offer what it no longer does.
        if (optionIds.some((id) => !offered.includes(id as RoleId))) return fail(error('notFound'));
        if ((row.style !== 'menu' && chosen.length !== 1) || (row.onePick && chosen.length > 1)) return fail(error('notFound'));

        const member = await discord.fetchMember(guild, user);
        if (!member.ok) {
          failed(guild, user, chosen[0] ?? offered[0]!, member.error);
          return fail({ ...error('cannotGrant'), roleId: chosen[0] ?? offered[0]! });
        }
        const held = new Set(member.value.roleIds);
        const others = offered.filter((role) => held.has(role) && !chosen.includes(role));
        let added = chosen.filter((role) => !held.has(role));
        let removed = others;
        if (row.style !== 'menu') {
          // A second press on a role the member has takes it away, and only that one.
          if (held.has(chosen[0]!)) removed = chosen;
          else if (!row.onePick) removed = [];
          added = held.has(chosen[0]!) ? [] : chosen;
        }

        return change(guild, user, removed, added);
      });
    },

    onMessagesDeleted(guild, channel, ids) {
      // Asked first, because a clear deletes thousands and most channels have no such message.
      if (store.read((tx) => tx.selfRoles.countIn(guild, channel)) === 0) return;
      save((tx) => {
        for (const id of ids) tx.selfRoles.markMissing(guild, id);
      });
    },

    async createSelfRole(actor, input) {
      const read = await allowed(actor, input);
      if (!read.ok) return read;
      const guild = actor.guildId;
      if (!takesMessages(guild, read.value.channelId)) return noChannel();
      if (cannotTidy(read.value, guild)) return untidy();
      const now = discord.serverTime();
      const row: SelfRoleRow = { ...read.value, id: newEntityId(now), guildId: guild, messageId: null, missing: false };
      // Saved before it is posted, which also holds its place among the 50.
      const saved = save((tx) => {
        tx.guilds.ensure(guild, now);
        if (tx.selfRoles.count(guild) >= mostSelfRoleMessages) return false;
        tx.selfRoles.insert(row);
        return true;
      });
      if (!saved.ok) return saved;
      if (!saved.value) return fail({ ...error('tooMany'), limit: mostSelfRoleMessages });
      return inTurn(`message ${row.id}`, async () => {
        const posted = await postAnew(row, row);
        if (!posted.ok) save((tx) => tx.selfRoles.remove(guild, row.id));
        return posted;
      });
    },

    async updateSelfRole(actor, id, input) {
      const read = await allowed(actor, input);
      if (!read.ok) return read;
      const guild = actor.guildId;
      return inTurn(`message ${id}`, async () => {
        const row = find(guild, id);
        if (!row) return fail(error('notFound'));
        if (read.value.style !== row.style) return invalid('style', 'cannot be changed once the message is posted');
        // Asked before Discord is, so that what is posted and what is saved do not come apart.
        if (!store.writable()) return fail(error('notWritable'));
        if (takesMessages(guild, read.value.channelId) && cannotTidy(read.value, guild)) return untidy();
        const next: SelfRoleRow = { ...row, ...read.value };
        if (next.channelId !== row.channelId) {
          return takesMessages(guild, next.channelId) ? postAnew(next, row) : noChannel();
        }
        if (row.messageId !== null && !row.missing) {
          const had = new Set(emojisOf(row).map(emojiKey));
          const has = new Set(emojisOf(next).map(emojiKey));
          const dropped = emojisOf(row).filter((e) => !has.has(emojiKey(e)));
          const fresh = emojisOf(next).filter((e) => !had.has(emojiKey(e)));
          // Taken off first: a message holds 20 different emoji, and those no longer offered would keep their places.
          await withdraw(guild, row.channelId, row.messageId, dropped);
          // Added before the text names them, so that a failure changes nothing that can be read.
          const reacted = await react(guild, row.channelId, row.messageId, fresh);
          let cause = reacted.cause?.code === 'notFound' ? null : reacted.cause;
          if (!cause) {
            const edited = await requests(guild).edit(row.channelId, row.messageId, messageFor(next));
            next.missing = !edited.ok;
            if (!edited.ok && edited.error.code !== 'notFound') cause = edited.error;
          }
          if (cause) {
            await unreact(guild, row.channelId, row.messageId, reacted.added);
            await react(guild, row.channelId, row.messageId, dropped);
            return fail({ ...error('cannotPost'), cause });
          }
        }
        const saved = save((tx) => {
          // A recreate or a deletion that happened while Discord was asked stands.
          const now = tx.selfRoles.get(guild, id);
          if (now) {
            next.channelId = now.channelId;
            next.missing ||= now.missing;
          }
          tx.selfRoles.update(next);
        });
        return saved.ok ? ok(view(next)) : saved;
      });
    },

    async repostSelfRole(actor, id) {
      const manage = await access.check(actor, 'manageSettings');
      if (!manage.ok) return manage;
      const guild = actor.guildId;
      if (off(guild)) return fail(error('featureOff'));
      return inTurn(`message ${id}`, async () => {
        const row = find(guild, id);
        if (!row) return fail(error('notFound'));
        const may = await access.checkGrantable(actor, row.options.map((o) => o.roleId));
        if (!may.ok) return may;
        if (!store.writable()) return fail(error('notWritable'));
        if (!view(row).missing) return ok(view(row));
        // What it is missing from is not looked for: the message is gone, or its channel is.
        if (!takesMessages(guild, row.channelId)) return noChannel();
        return cannotTidy(row, guild) ? untidy() : postAnew(row, { ...row, missing: true });
      });
    },

    async removeSelfRole(actor, id) {
      for (const capability of ['manageSettings', 'grantRoles'] as const) {
        const may = await access.check(actor, capability);
        if (!may.ok) return may;
      }
      const guild = actor.guildId;
      return inTurn(`message ${id}`, async () => {
        const row = find(guild, id);
        if (!row) return fail(error('notFound'));
        if (!store.writable()) return fail(error('notWritable'));
        if (row.messageId !== null && !row.missing) {
          const deleted = await requests(guild).deleteMessage(row.channelId, row.messageId, audit);
          // One that is gone, or that the bot may no longer reach, must not keep the setup from being removed.
          if (!deleted.ok && deleted.error.code !== 'notFound' && deleted.error.code !== 'forbidden') return fail({ ...error('cannotPost'), cause: deleted.error });
        }
        const saved = save((tx) => tx.selfRoles.remove(guild, id));
        return saved.ok ? ok(undefined) : saved;
      });
    },

    async listSelfRoles(actor) {
      const manage = await access.check(actor, 'manageSettings');
      return manage.ok ? ok(store.read((tx) => tx.selfRoles.list(actor.guildId)).map(view)) : manage;
    },

    countIn: (guild, channel) => store.read((tx) => tx.selfRoles.countIn(guild, channel)),

    channelReplaced(tx, guild, from, to) {
      tx.selfRoles.replaceChannel(guild, from, to);
    },
  };
}
