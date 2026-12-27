import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import type { Snowflake } from '../core/index.ts';
import { begin, program, until } from '../testing/bot.ts';
import { browser, type Running } from '../testing/browser.ts';

const kickMembers = 1n << 1n;
const manageChannels = 1n << 4n;
const view = 1n << 10n;
const timeoutMembers = 1n << 40n;
const owner = '700' as Snowflake;
/** Ranks like the moderator and the bot. */
const peer = '510' as Snowflake;

/** The bot, with a moderator who may time out, kick and set slow mode. */
async function running(t: TestContext) {
  const bot = await begin(t);
  const { discord } = bot;
  const may = (discord.rolePermissions.get(discord.moderatorRole) ?? 0n) | kickMembers | manageChannels | view | timeoutMembers;
  discord.rolePermissions.set(discord.moderatorRole, may);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
  discord.memberRoles.set(peer, [discord.moderatorRole]);
  discord.memberRoles.set(owner, []);
  return bot;
}

function query(bot: Running, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(join(bot.folder.path, 'bot.sqlite'));
  try {
    return db.prepare(sql).all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}
const records = (bot: Running) => query(bot, 'SELECT kind, state, member_id, actor_id, reason, duration_ms FROM moderation_action ORDER BY id');
const entries = (bot: Running) => query(bot, "SELECT summary, details FROM log_entry WHERE kind = 'moderation' ORDER BY id")
  .map((row) => ({ summary: String(row.summary), details: JSON.parse(String(row.details)) as Record<string, unknown> }));
/** What was asked of Discord to change something about a member or a channel. */
const sent = ({ discord }: Running) => discord.requests.filter((r) => (r.method === 'PATCH' || r.method === 'DELETE') && /^\/(guilds\/\d+\/members|channels)\/\d+$/.test(r.path));
const said = async (bot: Running, command: string, options: Record<string, string | number>, user: Snowflake = bot.discord.moderator) => (await bot.ask(user, command, options)).reply;

const all = (member: Snowflake): [string, Record<string, string>][] => [['timeout', { member, duration: '10m' }], ['untimeout', { member }], ['kick', { member }]];

test('S15.1 a timeout, its end and a kick take effect, each with a record and a log entry', async (t) => {
  const bot = await running(t);
  const { discord } = bot;

  const before = discord.now();
  const given = await said(bot, 'timeout', { member: discord.member, duration: '10m', reason: 'too loud' });
  assert.equal(given.text, `Timed out <@${discord.member}> for 10 minutes.`);
  assert.equal(given.private, true);
  const lasts = Date.parse(discord.timeouts.get(discord.member) ?? '') - before;
  assert.ok(lasts > 590_000 && lasts < 610_000, String(lasts));

  assert.equal((await said(bot, 'untimeout', { member: discord.member, reason: 'quiet now' })).text, `Ended the timeout of <@${discord.member}>.`);
  assert.equal(discord.timeouts.has(discord.member), false);

  assert.equal((await said(bot, 'kick', { member: discord.member, reason: 'back again' })).text, `Kicked <@${discord.member}>.`);
  assert.equal(discord.memberRoles.has(discord.member), false);

  const done = { state: 'applied', member_id: discord.member, actor_id: discord.moderator };
  assert.deepEqual(records(bot), [
    { kind: 'timeout', reason: 'too loud', duration_ms: 600_000, ...done },
    { kind: 'untimeout', reason: 'quiet now', duration_ms: null, ...done },
    { kind: 'kick', reason: 'back again', duration_ms: null, ...done },
  ]);
  const who = { actor: discord.moderator, member: discord.member };
  assert.deepEqual(entries(bot), [
    { summary: 'A member was timed out', details: { ...who, reason: 'too loud', duration: '10 minutes' } },
    { summary: 'A timeout was ended', details: { ...who, reason: 'quiet now' } },
    { summary: 'A member was kicked', details: { ...who, reason: 'back again' } },
  ]);
  assert.deepEqual(sent(bot).map((r) => r.method), ['PATCH', 'PATCH', 'DELETE']);
});

test('S15.2 ending a timeout that is not there says so and sends nothing', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  assert.equal((await said(bot, 'untimeout', { member: discord.member })).text, `<@${discord.member}> has no timeout. Nothing was done.`);
  discord.timeouts.set(discord.member, new Date(discord.now() - 60_000).toISOString());
  assert.equal((await said(bot, 'untimeout', { member: discord.member })).text, `<@${discord.member}> has no timeout. Nothing was done.`);
  assert.deepEqual(sent(bot), []);
  assert.deepEqual(records(bot), []);
});

test('S15.3 nobody acts on the owner, the bot, themselves or a member who ranks as high', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const refused = async (member: Snowflake, why: RegExp) => {
    for (const [command, options] of all(member)) assert.match((await said(bot, command, options)).text, why, `${command} ${member}`);
  };
  for (const member of [owner, discord.botId, discord.moderator]) await refused(member, /server owner, on me or on yourself\. Nothing was done\./);
  // The same rank, then a higher one.
  await refused(peer, /ranks equal to or above you\. Nothing was done\./);
  await refused(discord.helper, /ranks equal to or above you\. Nothing was done\./);
  // Above the peer now, who still ranks with the bot.
  discord.memberRoles.set(discord.moderator, [discord.moderatorRole, discord.helperRole]);
  await refused(peer, /ranks equal to or above me.*Nothing was done\./);
  assert.match((await said(bot, 'kick', { member: '999' })).text, /not in this server\. Nothing was done\./);
  assert.deepEqual(sent(bot), []);
  assert.deepEqual(records(bot), []);
});

test('S15.4 the record is saved before the request, and marked failed or uncertain by what came of it', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  let seen: unknown;
  discord.intercept = (request) => {
    if (request.method !== 'DELETE') return null;
    seen = records(bot).map((one) => one.state);
    return { status: 403, body: { code: 50013, message: 'refused' } };
  };
  const refused = await said(bot, 'kick', { member: discord.member });
  assert.equal(refused.text, `Discord would not let me do that to <@${discord.member}>. Nothing was changed.`);
  assert.deepEqual(seen, ['requested']);
  assert.deepEqual(records(bot).map((one) => one.state), ['failed']);
  assert.deepEqual(entries(bot).map((one) => one.summary), ['A member could not be kicked']);

  discord.intercept = (request) => (request.method === 'DELETE' ? { status: 500, body: {} } : null);
  const unsure = await said(bot, 'kick', { member: discord.member });
  assert.match(unsure.text, /may or may not have been done/);
  assert.deepEqual(records(bot).map((one) => one.state), ['failed', 'uncertain']);
  assert.equal(sent(bot).length, 2, 'a kick is not sent twice');
});

test('S15.4 a program killed while asking marks the record uncertain and does not ask again', async (t) => {
  const bot = await running(t);
  const { discord, folder } = bot;
  await bot.stop();
  const run = await program(discord, folder);
  discord.intercept = (request) => (request.method === 'DELETE' ? new Promise(() => {}) : null);
  discord.command(discord.moderator, 'kick', { member: discord.member });
  await until('the kick', () => discord.requests.some((r) => r.method === 'DELETE'), 20_000);
  await run.kill();
  assert.deepEqual(records(bot).map((one) => one.state), ['requested']);

  discord.intercept = () => null;
  await bot.start();
  await until('the record to be settled', () => records(bot)[0]?.state === 'uncertain');
  assert.deepEqual(sent(bot), []);
  assert.equal(discord.memberRoles.has(discord.member), true);
  assert.deepEqual(entries(bot).map((one) => one.summary), ['A member may not have been kicked']);
});

test('S15.5 a timeout over 28 days and a reason over 400 characters are refused', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const member = discord.member;
  for (const duration of ['29d', '28d 1s', '0m', 'soon', '']) {
    assert.match((await said(bot, 'timeout', { member, duration })).text, /up to 28 days/, duration);
  }
  for (const [command, options] of all(member)) {
    assert.match((await said(bot, command, { ...options, reason: 'x'.repeat(401) })).text, /400 characters/, command);
  }
  assert.deepEqual(sent(bot), []);
  assert.deepEqual(records(bot), []);
  const before = Date.now();
  assert.match((await said(bot, 'timeout', { member, duration: '28d', reason: 'x'.repeat(400) })).text, /^Timed out/);
  // Asked for a little short of the limit, so that the time the request takes cannot put it over.
  const { communication_disabled_until: until_ } = (sent(bot)[0]?.body ?? {}) as { communication_disabled_until: string };
  assert.ok(Date.parse(until_) < before + 28 * 86_400_000, until_);
});

test('S15.6 slow mode is set and turned off by someone who may manage that channel', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const other = discord.addChannel('other');
  const news = discord.addChannel('news', { type: 5 });
  const closed = discord.addChannel('closed', { overwrites: [{ id: discord.moderator, type: 1, allow: '0', deny: String(manageChannels) }] });

  assert.equal((await said(bot, 'slowmode', { seconds: 30, channel: other.id })).text, `Slow mode in <#${other.id}> is now 30 seconds.`);
  discord.commandsIn = other.id;
  assert.equal((await said(bot, 'slowmode', { seconds: 0 })).text, `Slow mode in <#${other.id}> is now off.`);
  assert.deepEqual(sent(bot).map((r) => [r.path, r.body]), [[`/channels/${other.id}`, { rate_limit_per_user: 30 }], [`/channels/${other.id}`, { rate_limit_per_user: 0 }]]);

  assert.match((await said(bot, 'slowmode', { seconds: 30, channel: closed.id })).text, /you need \*\*.*Manage Channels/i);
  assert.match((await said(bot, 'slowmode', { seconds: 21_601 })).text, /21,600 seconds/);
  assert.match((await said(bot, 'slowmode', { seconds: 30, channel: news.id })).text, /text, voice, stage, forum and media channels/);
  assert.equal(sent(bot).length, 2);
  assert.deepEqual(records(bot), []);
  assert.deepEqual(entries(bot).map((one) => [one.summary, one.details]), [
    ['Slow mode was set', { actor: discord.moderator, channel: other.id, seconds: 30 }],
    ['Slow mode was set', { actor: discord.moderator, channel: other.id, seconds: 0 }],
  ]);
});

test('S15.7 the dashboard does the same four things with the same refusals', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const other = discord.addChannel('other');
  const person = browser(bot);
  await person.signIn(discord.moderator, [discord.guildId]);
  const send = async (method: string, path: string, body: unknown) => {
    const answer = await person.open(`/api/servers/${discord.guildId}${path}`,
      { method, headers: { origin: 'http://localhost:8080', 'content-type': 'application/json' }, body });
    return { status: answer.status, body: JSON.parse(answer.text) as Record<string, unknown> };
  };
  const post = (action: string, member: Snowflake, body: object = {}) => send('POST', `/members/${member}/${action}`, body);
  const refusal = async (answer: Promise<{ status: number; body: Record<string, unknown> }>, status: number, code: string) => {
    const got = await answer;
    assert.deepEqual([got.status, got.body.code], [status, code]);
  };

  await refusal(post('untimeout', discord.member), 409, 'notTimedOut');
  await refusal(post('kick', owner), 403, 'protectedMember');
  await refusal(post('kick', peer), 403, 'actorOutranked');
  await refusal(post('kick', '999' as Snowflake), 404, 'notFound');
  await refusal(post('timeout', discord.member, { durationMs: 29 * 86_400_000 }), 400, 'invalidDuration');
  await refusal(post('timeout', discord.member, {}), 400, 'invalidDuration');
  await refusal(post('kick', discord.member, { reason: 'x'.repeat(401) }), 400, 'reasonTooLong');
  await refusal(send('PUT', `/channels/${other.id}/slow-mode`, { seconds: 21_601 }), 400, 'invalidDuration');
  assert.deepEqual(sent(bot), []);

  assert.equal((await post('timeout', discord.member, { durationMs: 600_000, reason: 'from the web' })).status, 200);
  assert.equal((await post('untimeout', discord.member)).status, 200);
  assert.equal((await post('kick', discord.member)).status, 200);
  const slow = await send('PUT', `/channels/${other.id}/slow-mode`, { seconds: 10 });
  assert.deepEqual([slow.status, slow.body], [200, { channelId: other.id, seconds: 10 }]);
  assert.deepEqual(records(bot).map((one) => [one.kind, one.state, one.actor_id]), [
    ['timeout', 'applied', discord.moderator], ['untimeout', 'applied', discord.moderator], ['kick', 'applied', discord.moderator],
  ]);
});

test('S15.8 with moderation off all four are refused', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  discord.rolePermissions.set(discord.moderatorRole, (discord.rolePermissions.get(discord.moderatorRole) ?? 0n) | (1n << 5n));
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
  assert.match((await said(bot, 'feature', { feature: 'moderation', state: 'off' })).text, /Moderation is now off/);
  for (const [command, options] of [...all(discord.member), ['slowmode', { seconds: 5 }] as const]) {
    assert.match((await said(bot, command, options)).text, /Moderation is turned off/, command);
  }
  assert.deepEqual(sent(bot), []);
  assert.deepEqual(records(bot), []);
});

test('S15 each action needs its own permission, of the person and of the bot', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const give = (permissions: bigint) => {
    discord.rolePermissions.set(discord.moderatorRole, permissions);
    discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
  };
  for (const [command, options] of all(discord.member)) {
    assert.match((await said(bot, command, options, discord.member)).text, /You need .*(Timeout|Kick) Members.*Nothing was done\./, command);
  }
  // The bot holds the same role as the moderator, and is left without it first.
  const botHolds = (roles: Snowflake[]) => {
    discord.memberRoles.set(discord.botId, roles);
    discord.dispatch('GUILD_MEMBER_UPDATE', { guild_id: discord.guildId, user: { id: discord.botId }, roles });
  };
  botHolds([]);
  for (const [command, options] of all(discord.member)) {
    assert.match((await said(bot, command, options)).text, /I need .*(Timeout|Kick) Members.*Nothing was done\./, command);
  }
  botHolds([discord.moderatorRole]);
  give(view | kickMembers);
  assert.match((await said(bot, 'timeout', { member: discord.member, duration: '10m' })).text, /You need .*Timeout Members/);
  give(view | timeoutMembers);
  assert.match((await said(bot, 'kick', { member: discord.member })).text, /You need .*Kick Members/);
  assert.deepEqual(sent(bot), []);
  assert.deepEqual(records(bot), []);
});

test('S15.6 a thread is told that it takes no slow mode, and a refused or unsaveable change makes no log entry', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const other = discord.addChannel('other');
  discord.commandsIn = '424242' as Snowflake;
  assert.match((await said(bot, 'slowmode', { seconds: 5 })).text, /text, voice, stage, forum and media channels/);
  discord.intercept = (request) => (request.path === `/channels/${other.id}` ? { status: 403, body: { code: 50013, message: 'refused' } } : null);
  assert.match((await said(bot, 'slowmode', { seconds: 5, channel: other.id })).text, /would not let me/);
  discord.intercept = () => null;
  const asked = sent(bot).length;
  const db = new DatabaseSync(join(bot.folder.path, 'bot.sqlite'));
  db.exec('BEGIN IMMEDIATE');
  try {
    assert.match((await said(bot, 'slowmode', { seconds: 5, channel: other.id })).text, /cannot save anything/);
  } finally {
    db.close();
  }
  assert.equal(sent(bot).length, asked);
  assert.deepEqual(entries(bot), []);
});

test('S15.7 the dashboard refuses those without rights, hidden channels and other sites, and takes half a character', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const hidden = discord.addChannel('hidden', { overwrites: [{ id: discord.moderator, type: 1, allow: '0', deny: String(view) }] });
  const send = async (user: Snowflake, method: string, path: string, body: unknown, origin = 'http://localhost:8080') => {
    const person = browser(bot);
    await person.signIn(user, [discord.guildId]);
    const answer = await person.open(`/api/servers/${discord.guildId}${path}`, { method, headers: { origin, 'content-type': 'application/json' }, body });
    return answer.status;
  };
  assert.equal(await send(discord.member, 'POST', `/members/${peer}/kick`, {}), 403);
  assert.equal(await send(discord.moderator, 'PUT', `/channels/${hidden.id}/slow-mode`, { seconds: 10 }), 404);
  assert.equal(await send(discord.moderator, 'POST', `/members/${discord.member}/kick`, {}, 'http://elsewhere.example'), 403);
  assert.deepEqual(sent(bot), []);
  assert.equal(await send(discord.moderator, 'POST', `/members/${discord.member}/kick`, { reason: 'bad \ud800 text' }), 200);
  assert.deepEqual(records(bot).map((one) => [one.state, one.reason]), [['applied', 'bad \ufffd text']]);
});
