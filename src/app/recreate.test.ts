import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import type { Snowflake } from '../core/index.ts';
import { begin, program, until } from '../testing/bot.ts';
import type { FakeChannel, FakeDiscord, GivenOptions, Seen } from '../testing/discord.ts';

const quick = { saving: 20, firstRetry: 10, longestRetry: 50, privateProgress: 0, publicProgress: 0 };
const bits = { administrator: 1n << 3n, channels: 1n << 4n, view: 1n << 10n, send: 1n << 11n, manage: 1n << 13n, history: 1n << 16n, permissions: 1n << 28n };
const rules = [{ id: '100' as Snowflake, type: 0 as const, allow: '0', deny: String(bits.view) }, { id: '600' as Snowflake, type: 0 as const, allow: String(bits.view | bits.manage), deny: '0' }, { id: '700' as Snowflake, type: 1 as const, allow: String(bits.view), deny: '0' }];
const properties = { topic: 'What to do', rate_limit_per_user: 30, nsfw: true, default_auto_archive_duration: 4320 };

/** Lets moderators, and with them the bot, manage channels. */
function allowChannels(discord: FakeDiscord, allowed = true): void {
  const held = (discord.rolePermissions.get(discord.moderatorRole) ?? 0n) & ~bits.channels;
  discord.rolePermissions.set(discord.moderatorRole, allowed ? held | bits.channels : held);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
}
/** Tells the bot the server's settings as they are now. */
function tellServer(discord: FakeDiscord): void {
  const roles = [...discord.rolePermissions.keys()].map((id, at) => discord.role(id, id, at));
  discord.dispatch('GUILD_UPDATE', { id: discord.guildId, owner_id: '700', roles, ...discord.server });
}
/** A channel with settings and rules of its own, some messages and a thread. */
function room(discord: FakeDiscord, name = 'plans'): FakeChannel {
  const parent = discord.addChannel(`${name} group`, { type: 4 });
  const made = discord.addChannel(name, { parentId: parent.id, position: 7, overwrites: rules, properties });
  discord.post(5, { to: made, daysOld: 20 });
  discord.thread({ parentId: made.id, replies: 1, daysOld: 3 });
  return made;
}
const named = (discord: FakeDiscord, name: string): FakeChannel[] => discord.others.filter((c) => c.name === name);
const temporary = (discord: FakeDiscord): FakeChannel[] => discord.others.filter((c) => c.name.startsWith('clearing-'));
const isCreate = (r: Seen): boolean => r.method === 'POST' && r.path === '/guilds/100/channels';
const isDeleteOf = (id: string) => (r: Seen): boolean => r.method === 'DELETE' && r.path === `/channels/${id}`;
const isRename = (r: Seen): boolean => r.method === 'PATCH' && /^\/channels\/\d+$/.test(r.path);
const refused = (status: number, code: number) => ({ status, body: { code, message: 'refused' } });
const ended = /^(Replaced|Not replaced|Cleared, but|The old channel is gone|\*\*)/;

async function recreating(t: TestContext) {
  const bot = await begin(t, quick);
  const { discord, ask, text } = bot;
  allowChannels(discord);
  const old = room(discord);
  /** Confirms the recreate and answers its token. */
  const go = async (options: GivenOptions = { channel: old.id }) => {
    const { token, confirm } = await ask(discord.moderator, 'clear', { method: 'recreate', ...options });
    assert.notEqual(confirm, '', text(token));
    discord.press(discord.moderator, confirm, token);
    return token;
  };
  const end = (token: string) => until('the report', () => ended.test(text(token) ?? '') && text(token), 10_000);
  const refusal = async (options: GivenOptions, user = discord.moderator) => {
    const { reply, confirm } = await ask(user, 'clear', { method: 'recreate', ...options });
    assert.equal(confirm, '');
    return reply.text;
  };
  return { ...bot, old, go, end, refusal };
}

test('S8.1: the new channel is like the old one, which is gone with its messages and threads', async (t) => {
  const { discord, old, go, end } = await recreating(t);
  const report = await end(await go());
  const [made, ...more] = named(discord, 'plans');
  assert.ok(made && made.id !== old.id);
  assert.equal(report, `Replaced: <#${made.id}> is new and empty.`);
  assert.deepEqual({ ...made, id: old.id }, { ...old, messages: [] });
  assert.deepEqual([more, temporary(discord), discord.threads], [[], [], []]);
  assert.equal(discord.requests.some((r) => r.path.endsWith('/bulk-delete') || /\/messages\/\d+$/.test(r.path)), false, 'no message is deleted one at a time');
  const order = discord.requests.filter((r) => isCreate(r) || isRename(r) || isDeleteOf(old.id)(r)).map((r) => r.method);
  assert.deepEqual(order, ['POST', 'DELETE', 'PATCH']);
});

for (const { name, type, given, sent } of [
  {
    name: 'forum', type: 15,
    given: { topic: null, default_sort_order: null, available_tags: [{ id: '77', name: 'solved', moderated: true, emoji_id: null, emoji_name: null }], flags: 16 | 2, default_forum_layout: 2, last_message_id: '5' },
    sent: { available_tags: [{ name: 'solved', moderated: true, emoji_id: null, emoji_name: null }], flags: 16, default_forum_layout: 2 },
  },
  { name: 'voice', type: 2, given: { bitrate: 64_000, user_limit: 4, rtc_region: null, video_quality_mode: 2, topic: 'x' }, sent: { bitrate: 64_000, user_limit: 4, video_quality_mode: 2 } },
  { name: 'announcement', type: 5, given: { topic: 'News', rate_limit_per_user: 0 }, sent: { topic: 'News' } },
]) {
  test(`S8.1: a new ${name} channel gets the settings its kind has, and none that Discord sets itself`, async (t) => {
    const { discord, go, end } = await recreating(t);
    const old = discord.addChannel('special', { type, properties: given });
    assert.match(await end(await go({ channel: old.id })), /^Replaced/);
    const { name: called, ...body } = (discord.requests.find(isCreate)?.body ?? {}) as Record<string, unknown>;
    assert.match(String(called), /^clearing-[0-9a-f]{16}$/);
    assert.deepEqual(body, { ...sent, type, position: old.position, parent_id: null, permission_overwrites: [] });
  });
}

test('S8.2: without the method nothing is recreated, and the preview of a recreate warns of what is lost', async (t) => {
  const { discord, ask, old, report, text } = await recreating(t);
  const inPlace = await ask(discord.moderator, 'clear', { channel: old.id });
  assert.match(inPlace.reply.text, /Method: in place\./);
  await report(discord.press(discord.moderator, inPlace.confirm, inPlace.token));
  assert.deepEqual([named(discord, 'plans'), discord.requests.filter(isCreate)], [[old], []]);

  discord.server.system_channel_id = old.id;
  discord.server.afk_channel_id = old.id;
  tellServer(discord);
  discord.onboarding = { enabled: true, default_channel_ids: [], prompts: [{ options: [{ channel_ids: [old.id] }] }] };
  const { reply, token } = await ask(discord.moderator, 'clear', { channel: old.id, method: 'recreate' });
  for (const part of [/Method: recreate\./, /new ID/, /Webhooks and invites/, /Pinned messages/, /system messages/, /idle voice/, /onboarding/, /cannot be brought back/]) assert.match(reply.text, part);
  assert.doesNotMatch(reply.text, /follow an announcement/);
  assert.equal(discord.requests.filter(isCreate).length, 0, text(token));
});

for (const [name, options] of Object.entries({
  user: { user: '501' }, last: { last: 5 }, from: { from: 'bots' }, before: { before: '2026-12-01' }, after: { after: '2026-12-01' }, 'keep-pinned': { 'keep-pinned': true },
} as Record<string, GivenOptions>)) {
  test(`S8.2: recreating with ${name} is refused`, async (t) => {
    const { discord, old, refusal } = await recreating(t);
    assert.match(await refusal({ channel: old.id, ...options }), /leave out `keep-pinned`/);
    assert.match(await refusal({ channel: old.id, 'skip-confirmation': true, ...options }), /leave out `keep-pinned`/);
    assert.equal(discord.requests.some(isCreate), false);
  });
}

for (const { name, at, answer, says } of [
  { name: 'Discord refuses', at: isCreate, answer: refused(400, 50035), says: /Discord refused with code 50035\. Nothing was changed\.$/ },
  { name: 'the server is full', at: isCreate, answer: refused(400, 30013), says: /as many channels as Discord allows.*Nothing was changed\.$/ },
  { name: 'the bot lost the permission', at: isCreate, answer: refused(403, 50013), says: /I do not have .*Nothing was changed\.$/ },
]) {
  test(`S8.3: when the new channel cannot be made because ${name}, the old one is untouched`, async (t) => {
    const { discord, old, go, end } = await recreating(t);
    discord.intercept = (r) => (at(r) ? answer : null);
    const report = await end(await go());
    assert.match(report, new RegExp(`^Not replaced: <#${old.id}>\\.`));
    assert.match(report, says);
    assert.deepEqual([named(discord, 'plans'), temporary(discord), old.messages.length, discord.threads.length], [[old], [], 5, 1]);
    assert.equal(discord.requests.some(isDeleteOf(old.id)), false);
  });
}

for (const [name, answer, says] of [
  ['forbidden', refused(403, 50013), /I do not have .*Nothing was changed\.$/],
  ['refused for a Community server', refused(400, 50074), /A Community server needs this channel\. Nothing was changed\.$/],
  ['answered by "not found" for another reason', refused(404, 10004), /refused with code 10004\. Nothing was changed\.$/],
] as const) {
  test(`S8.3: when deleting the old channel is ${name}, the new one is removed`, async (t) => {
    const { discord, old, go, end } = await recreating(t);
    discord.intercept = (r) => (isDeleteOf(old.id)(r) ? answer : null);
    assert.match(await end(await go()), says);
    assert.deepEqual([named(discord, 'plans'), temporary(discord), old.messages.length], [[old], [], 5]);
  });
}

test('S8.3: when someone deletes the new channel first, the old one stays', async (t) => {
  const { discord, old, go, end } = await recreating(t);
  discord.intercept = (r) => {
    const [made] = temporary(discord);
    if (made && r.path === `/channels/${made.id}`) discord.removeChannel(made);
    return null;
  };
  assert.match(await end(await go()), /The new channel was deleted before it could take the place/);
  assert.deepEqual([discord.requests.some(isDeleteOf(old.id)), named(discord, 'plans'), old.messages.length], [false, [old], 5]);
});

test('S8.3: when the new channel is deleted while the last check of the requester waits for Discord, the old one stays', async (t) => {
  const { discord, old, go, end } = await recreating(t);
  let failures = 0;
  discord.intercept = (r) => {
    const [made] = temporary(discord);
    if ((!made && failures === 0) || failures === 8 || r.path !== `/guilds/100/members/${discord.moderator}`) return null;
    failures += 1;
    if (made) discord.removeChannel(made);
    return refused(503, 0);
  };
  assert.match(await end(await go()), /The new channel was deleted before it could take the place/);
  assert.deepEqual([failures, discord.requests.some(isDeleteOf(old.id)), named(discord, 'plans'), old.messages.length], [8, false, [old], 5]);
});

test('S8.3: nothing is deleted while Discord does not say whether the new channel is there', async (t) => {
  const { discord, old, go, end } = await recreating(t);
  let failures = 0;
  discord.intercept = (r) => {
    const [made] = temporary(discord);
    if (!made || failures === 8 || r.method !== 'GET' || r.path !== `/channels/${made.id}`) return null;
    failures += 1;
    assert.equal(discord.requests.some(isDeleteOf(old.id)), false);
    return refused(503, 0);
  };
  assert.match(await end(await go()), /^Replaced/);
  assert.equal(failures, 8);
});

test('S8.3: deleting the new channel while the deletion of the old one waits for its turn keeps the old one', async (t) => {
  const bot = await begin(t, quick, { second: 1050 });
  const { discord, ask } = bot;
  allowChannels(discord);
  const old = room(discord);
  const other = discord.addChannel('busy');
  discord.post(400, { to: other, daysOld: 30 });
  const busy = await ask(discord.moderator, 'clear', { channel: other.id });
  discord.press(discord.moderator, busy.confirm, busy.token);
  const deletions = () => discord.requests.filter((r) => r.method === 'DELETE').length;
  await until('the other clear to fill the second', () => deletions() >= 20, 10_000);
  const { token, confirm } = await ask(discord.moderator, 'clear', { method: 'recreate', channel: old.id });
  discord.press(discord.moderator, confirm, token);
  let looked = false;
  let deletedInTime: boolean | null = null;
  discord.intercept = async (r) => {
    const [made] = temporary(discord);
    if (looked || !made || r.method !== 'GET' || r.path !== `/channels/${made.id}`) return null;
    looked = true;
    // Answered only once the other clear has no turn left, and the new channel goes right after the answer.
    for (let sent = -1; sent !== deletions();) {
      sent = deletions();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    setTimeout(() => {
      deletedInTime = discord.requests.some(isDeleteOf(old.id));
      discord.removeChannel(made);
    }, 100);
    return null;
  };
  await until('the report', () => ended.test(bot.text(token) ?? '') && bot.text(token), 30_000);
  await until('the new channel to go', () => deletedInTime !== null);
  assert.ok(deletedInTime || discord.others.includes(old), 'the old channel is not deleted after the new one has gone');
});

test('S8.3: the new channel is looked at after the old one, so deleting it while the old one is asked about again keeps the old one', async (t) => {
  const { discord, old, go, end } = await recreating(t);
  let failed = false;
  discord.intercept = (r) => {
    const [made] = temporary(discord);
    if (failed || !made || r.method !== 'GET' || r.path !== `/channels/${old.id}`) return null;
    failed = true;
    // After anything asked at the same moment has been answered, and before the repeat.
    setTimeout(() => discord.removeChannel(made), 100);
    return refused(503, 0);
  };
  assert.match(await end(await go()), /The new channel was deleted before it could take the place/);
  assert.deepEqual([failed, discord.requests.some(isDeleteOf(old.id)), named(discord, 'plans'), old.messages.length], [true, false, [old], 5]);
});

test('S8.3: a cancel while the two channels are looked at a last time is not too late', async (t) => {
  const { discord, old, go, ask } = await recreating(t);
  let looked = false;
  discord.intercept = async (r) => {
    const [made] = temporary(discord);
    if (looked || !made || r.method !== 'GET' || r.path !== `/channels/${made.id}`) return null;
    looked = true;
    const listed = await ask(discord.moderator, 'clears');
    discord.press(discord.moderator, listed.reply.buttons.find((b) => b.label.startsWith('Cancel'))?.id ?? '', listed.token);
    await until('the cancelling to be saved', async () => /Cancelling/.test((await ask(discord.moderator, 'clears')).reply.text));
    return null;
  };
  await go();
  await until('the end', async () => /Cancelled\. Nothing was changed\./.test((await ask(discord.moderator, 'clears')).reply.text));
  assert.deepEqual([discord.requests.some(isDeleteOf(old.id)), named(discord, 'plans'), temporary(discord)], [false, [old], []]);
});

for (const { name, change } of [
  { name: 'its rules', change: { overwrites: [...rules, { id: '500' as Snowflake, type: 1 as const, allow: '0', deny: String(bits.view) }] } },
  { name: 'its topic', change: { properties: { ...properties, topic: 'Something else' } } },
  { name: 'its category', change: { parentId: null } },
]) {
  test(`S8.1: when someone changes ${name} during the recreate, the new channel gets the change too`, async (t) => {
    const { discord, old, go, end } = await recreating(t);
    let changed = false;
    discord.intercept = () => {
      if (changed || !temporary(discord)[0]) return null;
      changed = true;
      Object.assign(old, change);
      return null;
    };
    assert.match(await end(await go()), /^Replaced/);
    const [made, ...more] = named(discord, 'plans');
    assert.ok(made && made.id !== old.id);
    assert.deepEqual({ ...made, id: old.id }, { ...old, messages: [] });
    assert.deepEqual([more, temporary(discord), discord.requests.filter(isCreate).length], [[], [], 2]);
  });
}

test('S8.1: permission rules that Discord gives in another order are no change', async (t) => {
  const { discord, old, go, end } = await recreating(t);
  discord.intercept = () => {
    if (temporary(discord)[0]) old.overwrites = rules.toReversed();
    return null;
  };
  assert.match(await end(await go()), /^Replaced/);
  assert.equal(discord.requests.filter(isCreate).length, 1);
});

test('S8.1: a change is not missed when Discord does not answer at first how the old channel is', async (t) => {
  const { discord, old, go, end } = await recreating(t);
  let failures = 0;
  discord.intercept = (r) => {
    if (failures === 4 || !temporary(discord)[0] || r.method !== 'GET' || r.path !== `/channels/${old.id}`) return null;
    failures += 1;
    old.properties = { ...properties, topic: 'Something else' };
    return refused(503, 0);
  };
  assert.match(await end(await go()), /^Replaced/);
  assert.deepEqual([failures, named(discord, 'plans')[0]?.properties.topic], [4, 'Something else']);
});

test('S8.3: once a deletion was sent, a change to the old channel does not remove the new one', async (t) => {
  const { discord, old, go, end } = await recreating(t);
  let lost = false;
  discord.intercept = (r) => {
    if (lost || !isDeleteOf(old.id)(r)) return null;
    lost = true;
    old.properties = { ...properties, topic: 'Something else' };
    return refused(502, 0);
  };
  assert.match(await end(await go()), /^Replaced/);
  assert.deepEqual([named(discord, 'plans').length, discord.requests.filter(isCreate).length], [1, 1]);
});

test('S8.1: a new name given during the recreate is taken over, without making the channel again', async (t) => {
  const { discord, old, go, end } = await recreating(t);
  discord.intercept = () => {
    if (temporary(discord)[0]) old.name = 'new-plans';
    return null;
  };
  assert.match(await end(await go()), /^Replaced/);
  assert.deepEqual([named(discord, 'new-plans').length, named(discord, 'plans').length, discord.requests.filter(isCreate).length], [1, 0, 1]);
});

test('S8.3: when someone deletes the old channel first, the new one is not removed but takes its place', async (t) => {
  const { discord, old, go, end } = await recreating(t);
  discord.intercept = (r) => {
    if (r.method === 'GET' && r.path === `/channels/${temporary(discord)[0]?.id}` && discord.others.includes(old)) discord.removeChannel(old);
    return null;
  };
  assert.match(await end(await go()), /^Replaced/);
  assert.equal(named(discord, 'plans').length, 1);
});

test('S8.3: when the new channel cannot be removed either, the report names it', async (t) => {
  const { discord, old, go, end } = await recreating(t);
  discord.intercept = (r) => (r.method === 'DELETE' && /^\/channels\/\d+$/.test(r.path) ? refused(403, 50013) : null);
  const report = await end(await go());
  assert.match(report, new RegExp(`The old channel is unchanged, but .*<#${temporary(discord)[0]?.id}>\\.$`));
  assert.equal(old.messages.length, 5);
});

test('S8.3: a deletion whose answer never came is looked up, not taken for a failure', async (t) => {
  const { discord, old, go, end } = await recreating(t);
  let lost = false;
  discord.intercept = (r) => {
    if (lost || !isDeleteOf(old.id)(r)) return null;
    lost = true;
    discord.removeChannel(old);
    return refused(502, 0);
  };
  assert.match(await end(await go()), /^Replaced/);
  assert.equal(discord.requests.filter(isDeleteOf(old.id)).length, 1);
  assert.equal(named(discord, 'plans').length, 1);
});

test('S8.3: a new channel whose answer never came is found again, and no second one is made', async (t) => {
  const { discord, go, end } = await recreating(t);
  const older = discord.addChannel('older');
  let lost = false;
  discord.intercept = (r) => {
    if (lost || !isCreate(r)) return null;
    lost = true;
    const { name, position } = r.body as { name: string; position: number };
    // A channel that was there before the clear is never taken for the new one.
    older.name = name;
    // Discord may change the way a name is written.
    discord.addChannel(name.toUpperCase().replace('-', '_'), { position, overwrites: rules, properties });
    return refused(502, 0);
  };
  assert.match(await end(await go()), /^Replaced/);
  assert.equal(discord.requests.filter(isCreate).length, 1);
  assert.equal(named(discord, 'plans').length, 1);
});

/** The steps of a recreate that ask Discord something, in order. The checks in between change nothing. */
const steps: { name: string; is: (r: Seen, old: string) => boolean }[] = [
  { name: 'reading the old channel', is: (r, old) => r.method === 'GET' && r.path === `/channels/${old}` },
  { name: 'looking for an earlier new channel', is: (r) => r.method === 'GET' && r.path === '/guilds/100/channels' },
  { name: 'making the new channel', is: isCreate },
  { name: 'checking the new channel', is: (r, old) => r.method === 'GET' && /^\/channels\/\d+$/.test(r.path) && r.path !== `/channels/${old}` },
  { name: 'deleting the old channel', is: (r, old) => isDeleteOf(old)(r) },
  { name: 'naming the new channel', is: isRename },
];
for (const { name, is } of steps) {
  for (const done of [false, true]) {
    test(`S8.4: killed while ${name}, ${done ? 'after' : 'before'} Discord did it, one channel with the right name is left`, async (t) => {
      const { discord, folder, ask, stop, start } = await begin(t, quick);
      await stop();
      allowChannels(discord);
      const old = room(discord);
      const running = await program(discord, folder);
      const { token, confirm } = await ask(discord.moderator, 'clear', { channel: old.id, method: 'recreate' });
      const homes = () => discord.others.filter((c) => c.type === 0).length;
      const least: number[] = [];
      discord.intercept = async (r) => {
        least.push(homes());
        if (running.killed() || !is(r, old.id)) return null;
        await running.kill();
        return done ? null : refused(503, 0);
      };
      discord.press(discord.moderator, confirm, token);
      await running.gone;
      await start();
      const shown = await until('the end', async () => {
        const { text } = (await ask(discord.moderator, 'clears')).reply;
        return /Replaced: /.test(text) && text;
      }, 10_000);
      const left = discord.others.filter((c) => c.type === 0);
      assert.equal(left.length, 1);
      assert.deepEqual([left[0]?.name, left[0]?.position, left[0]?.messages.length], ['plans', 7, 0]);
      assert.notEqual(left[0]?.id, old.id);
      assert.match(shown, new RegExp(`<#${left[0]?.id}> is new and empty`));
      assert.ok(Math.min(...least) >= 1, 'one of the two was always there');
    });
  }
}

for (const { name, is, change, replaced } of [
  { name: 'cancelled before the old channel was deleted', is: isCreate, change: 'cancel_requested_at = created_at', replaced: false },
  { name: 'cancelled once the old channel was being deleted', is: (r: Seen, old: string) => isDeleteOf(old)(r), change: 'cancel_requested_at = created_at', replaced: true },
  { name: 'more than an hour old once the old channel was being deleted', is: (r: Seen, old: string) => isDeleteOf(old)(r), change: 'created_at = created_at - 7200000', replaced: true },
]) {
  test(`S8.4: a recreate taken up again that was ${name} ${replaced ? 'is finished' : 'leaves only the old channel'}`, async (t) => {
    const { discord, folder, ask, stop, start } = await begin(t, quick);
    await stop();
    allowChannels(discord);
    const old = room(discord);
    const running = await program(discord, folder);
    const { token, confirm } = await ask(discord.moderator, 'clear', { channel: old.id, method: 'recreate' });
    discord.intercept = async (r) => {
      if (running.killed() || !is(r, old.id)) return null;
      await running.kill();
      return replaced ? refused(503, 0) : null;
    };
    discord.press(discord.moderator, confirm, token);
    await running.gone;
    const db = new DatabaseSync(join(folder.path, 'bot.sqlite'));
    db.exec(`UPDATE clear SET ${change}`);
    db.close();
    await start();
    await until('the end', async () => /Replaced: |Nothing was changed/.test((await ask(discord.moderator, 'clears')).reply.text), 10_000);
    assert.deepEqual([named(discord, 'plans').length, discord.others.includes(old), temporary(discord)], [1, !replaced, []]);
  });
}

test('S8.5: with two channels that carry the temporary name nothing is deleted, and the report names both', async (t) => {
  const { discord, old, go, end } = await recreating(t);
  discord.intercept = (r) => {
    if (!isCreate(r)) return null;
    const { name } = r.body as { name: string };
    discord.addChannel(name);
    discord.addChannel(name);
    return refused(502, 0);
  };
  const report = await end(await go());
  const spare = temporary(discord);
  assert.equal(spare.length, 2);
  for (const { id } of [old, ...spare]) assert.match(report, new RegExp(`<#${id}>`));
  assert.match(report, /Nothing was deleted/);
  assert.equal(discord.requests.some((r) => r.method === 'DELETE'), false);
  assert.equal(old.messages.length, 5);
});

test('S8.5: a first new channel that appears only while a second is made is not left behind unnoticed', async (t) => {
  const { discord, old, go, end } = await recreating(t);
  let creates = 0;
  discord.intercept = (r) => {
    if (!isCreate(r)) return null;
    creates += 1;
    if (creates === 1) return refused(502, 0);
    discord.addChannel((r.body as { name: string }).name);
    return null;
  };
  const report = await end(await go());
  const spare = temporary(discord);
  assert.equal(spare.length, 2);
  for (const { id } of spare) assert.match(report, new RegExp(`<#${id}>`));
  assert.deepEqual([discord.requests.some((r) => r.method === 'DELETE'), old.messages.length], [false, 5]);
});

test('S8.5: a new channel that Discord does not list yet is not made again', async (t) => {
  const { discord, go, end } = await recreating(t);
  let creates = 0;
  discord.intercept = (r) => {
    if (isCreate(r)) creates += 1;
    if (isCreate(r) && creates === 1) return refused(502, 0);
    return creates > 1 && r.method === 'GET' && r.path === '/guilds/100/channels' ? { status: 200, body: [] } : null;
  };
  assert.match(await end(await go()), /^Replaced/);
  assert.equal(creates, 2);
});

test('S8.6: when the requester loses Manage Channels just before the deletion, the old channel stays', async (t) => {
  const { discord, old, go, end } = await recreating(t);
  discord.intercept = (r) => {
    if (isCreate(r)) discord.memberRoles.set(discord.moderator, []);
    return null;
  };
  assert.match(await end(await go()), /may no longer do this\. Nothing was changed\.$/);
  assert.equal(discord.requests.some(isDeleteOf(old.id)), false);
  assert.deepEqual([named(discord, 'plans'), temporary(discord), old.messages.length], [[old], [], 5]);
});

test('S8.7: a channel that cannot be recreated is refused, with clearing in place as the way out', async (t) => {
  const { discord, old, refusal, ask } = await recreating(t);
  discord.server.rules_channel_id = old.id;
  tellServer(discord);
  assert.notEqual((await ask(discord.moderator, 'clear', { channel: old.id, method: 'recreate' })).confirm, '', 'the setting means nothing outside Community servers');
  discord.server.features.push('COMMUNITY');
  tellServer(discord);
  assert.match(await refusal({ channel: old.id }), /Community server needs .*Use `method: in place`/);
  Object.assign(discord.server, { rules_channel_id: null, public_updates_channel_id: old.id });
  tellServer(discord);
  assert.match(await refusal({ channel: old.id }), /Community server needs .*Use `method: in place`/);

  const foreign = discord.addChannel('foreign', { overwrites: [{ id: '500' as Snowflake, type: 1, allow: '0', deny: String(bits.send) }] });
  assert.match(await refusal({ channel: foreign.id }), /I may not copy, because I do not have all the permissions in it\. Use `method: in place`/);
  const guarded = discord.addChannel('guarded', { overwrites: [{ id: '500' as Snowflake, type: 1, allow: String(bits.permissions), deny: '0' }] });
  assert.match(await refusal({ channel: guarded.id }), /only an administrator may\. Use `method: in place`/);
  assert.equal(discord.requests.some(isCreate), false);
});

test('S8.7: recreating needs Manage Channels from the person and from the bot', async (t) => {
  const { discord, old, refusal } = await recreating(t);
  assert.match(await refusal({ channel: old.id }, discord.helper), /^You need .*Manage Channels/);
  discord.rolePermissions.set(discord.helperRole, bits.manage | bits.channels | bits.view);
  discord.memberRoles.set(discord.moderator, [discord.moderatorRole, discord.helperRole]);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.helperRole, 'Helper', 2) });
  allowChannels(discord, false);
  assert.match(await refusal({ channel: old.id }), /^I need .*Manage Channels/);
});

test('S8.7: recreating a voice channel also needs Connect, from the person and from the bot', async (t) => {
  const { discord, refusal } = await recreating(t);
  const closedTo = (id: Snowflake, type: 0 | 1) => discord.addChannel(`closed-${id}`, { type: 2, overwrites: [{ id, type, allow: '0', deny: String(1n << 20n) }] });
  assert.match(await refusal({ channel: closedTo(discord.moderator, 1).id }), /^You need .*Connect/);
  assert.match(await refusal({ channel: closedTo(discord.botId, 1).id }), /^I need .*Connect/);
});

test('S8.8: when the last rename is refused, the report says so', async (t) => {
  const { discord, old, go, end } = await recreating(t);
  discord.intercept = (r) => (isRename(r) ? refused(403, 50013) : null);
  const report = await end(await go());
  const [made] = temporary(discord);
  assert.equal(report, `Cleared, but please rename <#${made?.id}> to **plans**: Discord did not let me do it.`);
  assert.equal(discord.others.includes(old), false);
});

test('S8.9: a cancel after the deletion began is too late, and the recreate finishes', async (t) => {
  const { discord, old, go, end, ask, text } = await recreating(t);
  const deleting = Promise.withResolvers<void>();
  const letGo = Promise.withResolvers<void>();
  discord.intercept = async (r) => {
    if (!isDeleteOf(old.id)(r)) return null;
    deleting.resolve();
    await letGo.promise;
    return null;
  };
  const token = await go();
  await deleting.promise;
  const listed = await ask(discord.moderator, 'clears');
  const button = listed.reply.buttons.find((b) => b.label.startsWith('Cancel'))?.id;
  if (button !== undefined) {
    discord.press(discord.moderator, button, listed.token);
    assert.match(await until('the answer', () => text(listed.token, 1)), /^It is too late to cancel this/);
  }
  assert.notEqual(button, undefined);
  letGo.resolve();
  assert.match(await end(token), /^Replaced/);
  assert.equal(named(discord, 'plans').length, 1);
});

test('S8.9: a cancel before the deletion removes the new channel and leaves the old one', async (t) => {
  const { discord, old, go, ask, text } = await recreating(t);
  const making = Promise.withResolvers<void>();
  const letGo = Promise.withResolvers<void>();
  discord.intercept = async (r) => {
    if (!isCreate(r)) return null;
    making.resolve();
    await letGo.promise;
    return null;
  };
  await go();
  await making.promise;
  const listed = await ask(discord.moderator, 'clears');
  discord.press(discord.moderator, listed.reply.buttons.find((b) => b.label.startsWith('Cancel'))?.id ?? '', listed.token);
  await until('the cancelling to be saved', async () => /Cancelling/.test((await ask(discord.moderator, 'clears')).reply.text));
  letGo.resolve();
  await until('the end', async () => /Cancelled\. Nothing was changed\./.test((await ask(discord.moderator, 'clears')).reply.text));
  assert.deepEqual([named(discord, 'plans'), temporary(discord), old.messages.length], [[old], [], 5]);
  assert.equal(text(listed.token, 1), undefined);
});

test('the replacement is held while the recreate runs, and what the database keeps names it', async (t) => {
  const { discord, folder, go, end, refusal } = await recreating(t);
  const naming = Promise.withResolvers<void>();
  const letGo = Promise.withResolvers<void>();
  discord.intercept = async (r) => {
    if (!isRename(r)) return null;
    naming.resolve();
    await letGo.promise;
    return null;
  };
  const token = await go();
  await naming.promise;
  const [made] = temporary(discord);
  assert.match(await refusal({ channel: made?.id ?? '' }), /already being cleared/);
  letGo.resolve();
  await end(token);
  const db = new DatabaseSync(join(folder.path, 'bot.sqlite'), { readOnly: true });
  const row = db.prepare('SELECT replacement_id AS replacement, snapshot FROM clear_target').get();
  db.close();
  assert.equal(row?.snapshot, null, 'the copy is not kept');
  assert.equal(String(row?.replacement), made?.id);
});

test('recreating the channel the command was given in works, and the end is shown in the new one', async (t) => {
  const { discord, old, ask } = await recreating(t);
  discord.commandsIn = old.id;
  const { token, confirm } = await ask(discord.moderator, 'clear', { method: 'recreate' });
  discord.expired.add(discord.press(discord.moderator, confirm, token));
  await until('the new channel', () => named(discord, 'plans').some((c) => c.id !== old.id));
  await until('the end', async () => /Replaced: /.test((await (async () => {
    discord.commandsIn = discord.channelId;
    const asked = discord.command(discord.moderator, 'clears');
    await until('the list', () => discord.replies.get(asked)?.[0]);
    return discord.replies.get(asked)?.[0]?.text ?? '';
  })())));
  assert.equal(discord.others.includes(old), false);
  assert.deepEqual(named(discord, 'plans').flatMap((c) => c.messages.map((m) => m.content)), [], 'after a clean end no progress message stays');
});

test('a report that would have gone to the old channel is shown in the new one', async (t) => {
  const { discord, old, ask } = await recreating(t);
  discord.commandsIn = old.id;
  discord.intercept = (r) => (isRename(r) ? refused(403, 50013) : null);
  const { token, confirm } = await ask(discord.moderator, 'clear', { method: 'recreate' });
  discord.expired.add(discord.press(discord.moderator, confirm, token));
  await until('the report in the new channel', () => temporary(discord)[0]?.messages.some((m) => /has ended/.test(m.content)), 10_000);
});

test('S8.2: onboarding that is switched off is not mentioned', async (t) => {
  const { discord, ask, old } = await recreating(t);
  discord.onboarding = { enabled: false, default_channel_ids: [old.id], prompts: [] };
  assert.doesNotMatch((await ask(discord.moderator, 'clear', { channel: old.id, method: 'recreate' })).reply.text, /onboarding/);
});

test('S8.2: every channel of a category can be recreated, and one that cannot is left out', async (t) => {
  const { discord, go, ask, text } = await recreating(t);
  const parent = discord.addChannel('many', { type: 4 });
  const channels = [0, 1, 2, 3].map((i) => discord.addChannel(`m${i}`, { parentId: parent.id, position: i }));
  const [, , , last] = channels;
  assert.ok(last);
  last.overwrites = [{ id: '500' as Snowflake, type: 1, allow: '0', deny: String(bits.send) }];
  discord.dispatch('CHANNEL_UPDATE', discord.otherChannel(last));
  const { reply } = await ask(discord.moderator, 'clear', { channel: parent.id, method: 'recreate' });
  assert.match(reply.text, /To replace \(3\)[\s\S]*Not replaced \(1\)[\s\S]*You can clear it in place/);
  const token = await go({ channel: parent.id });
  await until('the report', () => text(token)?.startsWith('Replaced 3 of 3 channels.'), 10_000);
  assert.deepEqual(discord.others.filter((c) => c.parentId === parent.id).map((c) => c.name).sort(), ['m0', 'm1', 'm2', 'm3']);
  assert.equal(discord.others.filter((c) => channels.includes(c)).length, 1);
});

for (const { old, options, offered, allowed = true } of [
  { old: 100, options: {}, offered: true }, { old: 100, options: {}, offered: false, allowed: false }, { old: 99, options: {}, offered: false }, { old: 150, options: { 'keep-pinned': true }, offered: false }, { old: 150, options: { user: '500' }, offered: false },
] as { old: number; options: GivenOptions; offered: boolean; allowed?: boolean }[]) {
  test(`clearing ${old} old messages in place with ${JSON.stringify(options)}${allowed ? '' : ' where recreating is not allowed'} ${offered ? 'mentions' : 'does not mention'} the faster method`, async (t) => {
    const { discord, ask } = await begin(t, quick);
    allowChannels(discord, allowed);
    discord.post(old, { daysOld: 20 });
    discord.post(30);
    assert.equal(/`method: recreate`/.test((await ask(discord.moderator, 'clear', options)).reply.text), offered);
  });
}

test('the faster method is mentioned when counting takes all the time there is', async (t) => {
  const { discord, ask } = await begin(t, { ...quick, counting: 500 });
  allowChannels(discord);
  discord.post(500, { daysOld: 20 });
  const slow = Promise.withResolvers<null>();
  let reads = 0;
  // Two reads of messages are answered, and no more, as when Discord makes the bot wait.
  discord.intercept = async ({ path }) => (path.startsWith('/channels/200/messages') && ++reads > 2 ? slow.promise : null);
  const { reply } = await ask(discord.moderator);
  discord.intercept = () => null;
  slow.resolve(null);
  assert.match(reply.text, /at least/);
  assert.match(reply.text, /`method: recreate`/);
});
