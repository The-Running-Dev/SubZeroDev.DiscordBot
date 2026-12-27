import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Millis, Snowflake } from '../core/index.ts';
import type { ChannelView, DiscordClient, GuildView, MemberView, OverwriteView } from '../discord/index.ts';
import { createAccess, permissionsOf } from './index.ts';

const id = (text: string): Snowflake => text as Snowflake;
const view = 1n << 10n;
const manage = 1n << 13n;
const history = 1n << 16n;
const [server, owner, person, bot, moderator, muted, room] = ['1', '2', '3', '4', '5', '6', '7'].map(id) as [Snowflake, Snowflake, Snowflake, Snowflake, Snowflake, Snowflake, Snowflake];

const role = (roleId: Snowflake, permissions: bigint) => [roleId, { id: roleId, name: 'r', position: 1, permissions, managed: false }] as const;
const member = (userId: Snowflake, roleIds: Snowflake[], timedOutUntil: number | null = null): MemberView => ({ userId, roleIds, timedOutUntil: timedOutUntil as Millis | null });
const rule = (ruleId: Snowflake, subject: 'role' | 'member', allow: bigint, deny: bigint): OverwriteView => ({ id: ruleId, subject, allow, deny });
const channel = (...overwrites: OverwriteView[]): ChannelView => ({ id: room, name: 'general', kind: 'text', parentId: null, position: 0, overwrites });
const guild = (c: ChannelView, extra: ReturnType<typeof role>[] = []): GuildView => ({
  id: server, ownerId: owner, available: true, channels: new Map([[room, c]]), self: member(bot, [moderator]),
  roles: new Map([role(server, view | history), role(moderator, manage), role(muted, 0n), ...extra]),
});
const held = (g: GuildView, m: MemberView): bigint => permissionsOf(g, m, g.channels.get(room) ?? null, 1000);

test('permissions follow the order Discord documents', () => {
  const open = guild(channel());
  assert.equal(held(open, member(person, [])), view | history);
  assert.equal(held(open, member(person, [moderator])), view | history | manage);
  assert.equal(held(guild(channel(rule(server, 'role', 0n, manage))), member(person, [moderator])), view | history, 'the rule for everyone removes it');
  assert.equal(held(guild(channel(rule(server, 'role', 0n, view), rule(moderator, 'role', view, 0n))), member(person, [moderator])), view | history | manage, 'a role rule wins over everyone');
  const both = guild(channel(rule(muted, 'role', 0n, manage), rule(moderator, 'role', manage, 0n)));
  assert.equal(held(both, member(person, [moderator, muted])), view | history | manage, 'among roles, allowing wins');
  assert.equal(held(guild(channel(rule(person, 'member', 0n, manage))), member(person, [moderator])), view | history, 'the rule for the member is last');
});

test('the owner and administrators may do everything, someone timed out may only read', () => {
  const closed = guild(channel(rule(server, 'role', 0n, view | manage | history)), [role(id('8'), 1n << 3n)]);
  assert.equal(held(closed, member(owner, [])) & manage, manage);
  assert.equal(held(closed, member(person, [id('8')])) & manage, manage);
  assert.equal(held(guild(channel()), member(person, [moderator], 2000)), view | history);
  assert.equal(held(guild(channel()), member(person, [moderator], 500)), view | history | manage);
});

test('when Discord cannot be asked, the answer is "cannot check", never "allowed"', async () => {
  const g = guild(channel());
  const unavailable = { ok: false, error: { module: 'discord', code: 'unavailable', mayHaveHappened: false } } as const;
  const actor = { guildId: server, userId: owner, via: 'command' } as const;
  const access = createAccess({
    guild: () => g, serverTime: () => 1000 as Millis,
    fetchMember: async () => unavailable, freshChannel: async () => unavailable,
  });
  assert.deepEqual(await access.check(actor, 'clearInPlace', room), { ok: false, error: { module: 'access', code: 'cannotCheck' } });
  const outage = createAccess({ guild: () => ({ ...g, available: false }), serverTime: () => 1000 as Millis, fetchMember: async () => ({ ok: true, value: member(owner, []) }), freshChannel: async () => unavailable });
  assert.deepEqual(await outage.check(actor, 'clearInPlace', room), { ok: false, error: { module: 'access', code: 'cannotCheck' } });
  assert.deepEqual(await access.checkBotFresh(server, 'clearInPlace', room), { ok: false, error: { module: 'access', code: 'cannotCheck' } });
  assert.equal(outage.checkBot(server, 'clearInPlace', room).ok, false);
  assert.deepEqual(access.botLacks(server, 'clearInPlace', id('999')), ['manageMessages', 'viewChannel', 'readMessageHistory']);
});

test('the fresh check goes by what Discord says now, not by what the bot remembers', async () => {
  const remembered = guild(channel());
  const asked = (answer: Awaited<ReturnType<DiscordClient['freshChannel']>>) => createAccess({
    guild: () => remembered, serverTime: () => 1000 as Millis, fetchMember: async () => ({ ok: true, value: remembered.self }), freshChannel: async () => answer,
  }).checkBotFresh(server, 'clearInPlace', room);
  const { roles, self } = remembered;
  const botMissing = { ok: false, error: { module: 'access', code: 'botMissing', capability: 'clearInPlace', channelId: room } };
  assert.deepEqual(await asked({ ok: true, value: { channel: channel(), roles, self } }), { ok: true, value: undefined });
  assert.deepEqual(await asked({ ok: true, value: { channel: channel(rule(server, 'role', 0n, history)), roles, self } }), botMissing);
  assert.deepEqual(await asked({ ok: true, value: { channel: channel(), roles, self: member(bot, []) } }), botMissing);
  assert.deepEqual(await asked({ ok: false, error: { module: 'discord', code: 'forbidden' } }), botMissing);
});
