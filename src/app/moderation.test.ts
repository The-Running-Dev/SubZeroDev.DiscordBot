import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import type { Snowflake } from '../core/index.ts';
import { begin, program, until } from '../testing/bot.ts';
import { browser, type Running } from '../testing/browser.ts';

const kickMembers = 1n << 1n;
const banMembers = 1n << 2n;
const manageChannels = 1n << 4n;
const view = 1n << 10n;
const timeoutMembers = 1n << 40n;
const owner = '700' as Snowflake;
/** Ranks like the moderator and the bot. */
const peer = '510' as Snowflake;

/** The bot, with a moderator who may time out, kick, ban and set slow mode. */
async function running(t: TestContext, limits?: Parameters<typeof begin>[2]) {
  const bot = await begin(t, {}, limits);
  const { discord } = bot;
  const may = (discord.rolePermissions.get(discord.moderatorRole) ?? 0n) | kickMembers | banMembers | manageChannels | view | timeoutMembers;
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

const all = (member: Snowflake): [string, Record<string, string>][] => [['timeout', { member, duration: '10m' }], ['untimeout', { member }], ['kick', { member }], ['ban', { member }]];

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
    assert.match((await said(bot, command, options, discord.member)).text, /You need .*(Timeout|Kick|Ban) Members.*Nothing was done\./, command);
  }
  // The bot holds the same role as the moderator, and is left without it first.
  const botHolds = (roles: Snowflake[]) => {
    discord.memberRoles.set(discord.botId, roles);
    discord.dispatch('GUILD_MEMBER_UPDATE', { guild_id: discord.guildId, user: { id: discord.botId }, roles });
  };
  botHolds([]);
  for (const [command, options] of all(discord.member)) {
    assert.match((await said(bot, command, options)).text, /I need .*(Timeout|Kick|Ban) Members.*Nothing was done\./, command);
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

const manageServer = 1n << 5n;
const serverB = '2000' as Snowflake;

/** What the moderators' role allows from now on. */
function moderatorsMay({ discord }: Running, permissions: bigint) {
  discord.rolePermissions.set(discord.moderatorRole, permissions);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
}
const warn = async (bot: Running, reason: string, user: Snowflake = bot.discord.moderator) => (await said(bot, 'warn', { member: bot.discord.member, reason }, user)).text;
/** The dashboard of one server, for someone signed in. */
async function dashboard(bot: Running, user: Snowflake = bot.discord.moderator, guild: Snowflake = bot.discord.guildId) {
  const page = browser(bot);
  await page.signIn(user, [bot.discord.guildId, guild]);
  const send = async (method: string, path: string, body?: object) => {
    const answer = await page.open(`/api/servers/${guild}${path}`, { method, headers: { origin: 'http://localhost:8080', 'content-type': 'application/json' }, ...(body ? { body } : {}) });
    return { status: answer.status, body: JSON.parse(answer.text) };
  };
  return { history: (query = '') => send('GET', `/history${query}`), post: (path: string, body: object = {}) => send('POST', path, body) };
}
const id = (bot: Running, reason: string) => String(query(bot, `SELECT id FROM moderation_action WHERE reason = '${reason}'`)[0]?.id);

test('S16.1 /warn adds a warning and says how many are active', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const first = await said(bot, 'warn', { member: discord.member, reason: 'first' });
  assert.equal(first.text, `Warned <@${discord.member}>. They now have 1 active warning.`);
  assert.equal(first.private, true);
  assert.equal(await warn(bot, 'second'), `Warned <@${discord.member}>. They now have 2 active warnings.`);

  const done = { kind: 'warn', state: 'applied', member_id: discord.member, actor_id: discord.moderator, duration_ms: null };
  assert.deepEqual(records(bot), [{ reason: 'first', ...done }, { reason: 'second', ...done }]);
  assert.deepEqual(entries(bot)[0], { summary: 'A member was warned', details: { actor: discord.moderator, member: discord.member, reason: 'first' } });
  assert.deepEqual(sent(bot), []);

  const web = await dashboard(bot);
  const third = await web.post(`/members/${discord.member}/warn`, { reason: 'third' });
  assert.deepEqual([third.status, third.body.activeWarnings, third.body.punishment, third.body.warning.kind, third.body.warning.reason], [200, 3, null, 'warn', 'third']);

  assert.match(await warn(bot, 'mine', discord.member), /You need .*Timeout Members.*Nothing was done\./);
  assert.match((await said(bot, 'warn', { member: owner })).text, /cannot be used on the server owner/);
  assert.match((await said(bot, 'warn', { member: peer })).text, /ranks equal to or above you/);
  assert.match((await said(bot, 'warn', { member: discord.member, reason: 'x'.repeat(401) })).text, /at most 400 characters/);
  assert.equal(records(bot).length, 3);
});

test('S16.2 the history lists warnings and actions, newest first, in Discord and on the dashboard', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const before = Math.trunc(discord.now() / 1000);
  await said(bot, 'timeout', { member: discord.member, duration: '10m', reason: 'too loud' });
  await warn(bot, 'spamming');
  await said(bot, 'untimeout', { member: discord.member });

  const shown = await said(bot, 'history', { member: discord.member });
  assert.equal(shown.private, true);
  const lines = shown.text.split('\n');
  const who = `of <@${discord.member}> by <@${discord.moderator}>`;
  assert.deepEqual(lines.map((line) => line.replace(/<t:\d+:f>/, 'WHEN')), [
    `WHEN Timeout ended ${who} (done)`,
    `**1.** WHEN Warning ${who} (active): spamming`,
    `WHEN Timeout for 10 minutes ${who} (done): too loud`,
  ]);
  const at = Number(/<t:(\d+):f>/.exec(lines[2] ?? '')?.[1]);
  assert.ok(at >= before && at <= before + 30, String(at));
  assert.deepEqual(shown.buttons.map((b) => b.label), ['Void 1', 'Refresh']);
  assert.equal((await said(bot, 'history', {})).text, shown.text);
  assert.equal((await said(bot, 'history', { member: peer })).text, `Nothing is recorded about <@${peer}>.`);

  const web = await dashboard(bot);
  const { status, body } = await web.history(`?member=${discord.member}`);
  assert.equal(status, 200);
  assert.equal(body.next, null);
  assert.deepEqual(body.items.map((one: Record<string, unknown>) => [one.kind, one.reason, one.actor, one.member, one.state, one.voided]), [
    ['untimeout', '', discord.moderator, discord.member, 'applied', null],
    ['warn', 'spamming', discord.moderator, discord.member, 'applied', null],
    ['timeout', 'too loud', discord.moderator, discord.member, 'applied', null],
  ]);
  assert.deepEqual((await web.history(`?member=${peer}`)).body, { items: [], next: null });
  assert.equal((await web.history()).body.items.length, 3);
});

test('S16.2 a long history comes in pages', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  for (let i = 1; i <= 10; i += 1) await warn(bot, `number ${i}`);
  const first = await bot.ask(discord.moderator, 'history', { member: discord.member });
  assert.match(first.reply.text, /number 10\n/);
  assert.doesNotMatch(first.reply.text, /number 2\n/);
  const older = first.reply.buttons.find((b) => b.label === 'Older');
  assert.ok(older);
  discord.press(discord.moderator, older.id, first.token);
  await until('the older ones', () => /number 1$/.test(bot.text(first.token) ?? ''));
  assert.match(bot.text(first.token) ?? '', /number 2\n/);
  assert.doesNotMatch(bot.text(first.token) ?? '', /number 3/);
});

test('S16.3 a voided warning stays in the history, marked, and no longer counts', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  await warn(bot, 'kept');
  await warn(bot, 'by mistake');
  const listed = await bot.ask(discord.moderator, 'history', { member: discord.member });
  const button = listed.reply.buttons.find((b) => b.label === 'Void 1');
  assert.ok(button);
  discord.press(discord.moderator, button.id, listed.token);
  await until('the mark', () => /voided/.test(bot.text(listed.token) ?? ''));
  const lines = (bot.text(listed.token) ?? '').split('\n').map((line) => line.replace(/<t:\d+:f>/g, 'WHEN'));
  const who = `of <@${discord.member}> by <@${discord.moderator}>`;
  assert.deepEqual(lines, [
    `WHEN Warning ${who} (voided by <@${discord.moderator}> WHEN, no longer counts): by mistake`,
    `**1.** WHEN Warning ${who} (active): kept`,
  ]);
  assert.equal(await warn(bot, 'next'), `Warned <@${discord.member}>. They now have 2 active warnings.`);
  assert.deepEqual(records(bot).map((one) => one.reason), ['kept', 'by mistake', 'next']);
  assert.deepEqual(entries(bot).map((one) => one.summary), ['A member was warned', 'A member was warned', 'A warning was voided', 'A member was warned']);

  const web = await dashboard(bot);
  const voided = await web.post(`/warnings/${id(bot, 'kept')}/void`);
  assert.equal(voided.status, 200);
  assert.equal(voided.body.voided.by, discord.moderator);
  assert.ok(voided.body.voided.at > 0);
  // Voiding it again changes nothing.
  assert.deepEqual((await web.post(`/warnings/${id(bot, 'kept')}/void`)).body, voided.body);
  assert.equal(entries(bot).filter((one) => one.summary === 'A warning was voided').length, 2);
  assert.equal(await warn(bot, 'last'), `Warned <@${discord.member}>. They now have 2 active warnings.`);

  await said(bot, 'kick', { member: discord.member, reason: 'not a warning' });
  const other = await web.post(`/warnings/${id(bot, 'not a warning')}/void`);
  assert.deepEqual([other.status, other.body.code], [409, 'notWarning']);
  assert.deepEqual(query(bot, 'SELECT reason FROM moderation_action WHERE voided_at IS NOT NULL ORDER BY id').map((row) => row.reason), ['kept', 'by mistake']);
});

test('S16.3 nobody voids a warning of a member who ranks with them or above', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  await warn(bot, 'before the promotion');
  discord.memberRoles.set(discord.member, [discord.moderatorRole]);
  const web = await dashboard(bot);
  const refused = await web.post(`/warnings/${id(bot, 'before the promotion')}/void`);
  assert.deepEqual([refused.status, refused.body.code], [403, 'actorOutranked']);
  assert.deepEqual(query(bot, 'SELECT voided_at FROM moderation_action'), [{ voided_at: null }]);
});

test('S16.4 only those who may time out, kick, ban or manage the server see the history', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  await warn(bot, 'secret reason');

  const refused = await said(bot, 'history', { member: discord.member }, discord.member);
  assert.match(refused.text, /You need one of .*Timeout Members.*Kick Members.*Ban Members.*Manage Server/);
  assert.doesNotMatch(refused.text, /secret reason/);
  const theirs = await (await dashboard(bot, discord.member)).history();
  assert.equal(theirs.status, 403);
  assert.equal(theirs.body.items, undefined);

  // A moderator who may delete messages, and nothing else of these.
  moderatorsMay(bot, view);
  assert.match((await said(bot, 'history', { member: discord.member })).text, /You need one of/);
  for (const one of [timeoutMembers, kickMembers, banMembers, manageServer]) {
    moderatorsMay(bot, view | one);
    const shown = await said(bot, 'history', { member: discord.member });
    assert.match(shown.text, /secret reason/, String(one));
    assert.equal(shown.buttons.some((b) => b.label === 'Void 1'), one === timeoutMembers, String(one));
  }

  moderatorsMay(bot, view | kickMembers);
  const web = await dashboard(bot);
  assert.equal((await web.history()).status, 200);
  const void_ = await web.post(`/warnings/${id(bot, 'secret reason')}/void`);
  assert.deepEqual([void_.status, void_.body.code], [403, 'actorMissing']);
});

test('S16.5 a record of one server is not found on another', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  await warn(bot, 'in server A');
  discord.invite(serverB);
  const channel = discord.addChannel('b', { guildId: serverB });
  const here = discord.commandsIn;

  const web = await dashboard(bot, owner, serverB);
  const elsewhere = await web.post(`/warnings/${id(bot, 'in server A')}/void`);
  assert.deepEqual([elsewhere.status, elsewhere.body.code], [404, 'notFound']);
  assert.deepEqual((await web.history()).body, { items: [], next: null });
  assert.deepEqual((await web.history(`?member=${discord.member}`)).body.items, []);

  const listed = await bot.ask(discord.moderator, 'history', { member: discord.member });
  const button = listed.reply.buttons.find((b) => b.label === 'Void 1');
  assert.ok(button);
  discord.commandsIn = channel.id;
  const pressed = discord.press(owner, button.id, listed.token);
  await until('a refusal', () => discord.replies.get(pressed)?.some((reply) => /cannot find that warning/.test(reply.text)));
  discord.commandsIn = here;
  assert.deepEqual(query(bot, 'SELECT voided_at FROM moderation_action'), [{ voided_at: null }]);
});

const replyTo = (bot: Running, token: string) => bot.discord.replies.get(token)?.[0];
const numbered = (text: string) => text.split('\n').filter((line) => /^\*\*\d+\.\*\*/.test(line)).length;
const voids = (buttons: { id: string; label: string }[]) => buttons.filter((b) => b.label.startsWith('Void '));
const reasonOf = (n: number) => `case ${n} ${'long '.repeat(77)}`;

test('S16.2 long reasons make a shorter page, with a button only for what can be read', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  for (let n = 1; n <= 8; n++) await warn(bot, reasonOf(n));
  let shown = await bot.ask(discord.moderator, 'history', { member: discord.member });
  let page = replyTo(bot, shown.token);
  const seen: string[] = [];
  while (page) {
    assert.equal(page.file, null);
    assert.equal(voids(page.buttons).length, numbered(page.text));
    seen.push(...[...page.text.matchAll(/case (\d)/g)].map((found) => String(found[1])));
    const older = page.buttons.find((b) => b.label === 'Older');
    if (!older) break;
    const token = discord.press(discord.moderator, older.id, shown.token);
    const before = page.text;
    await until('the older page', () => replyTo(bot, token)?.text !== before);
    page = replyTo(bot, token);
    shown = { ...shown, token };
  }
  assert.deepEqual(seen, ['8', '7', '6', '5', '4', '3', '2', '1']);
});

test('S16.3 voiding on an older page stays on that page', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  for (let n = 1; n <= 10; n++) await warn(bot, `case ${n}.`);
  const first = await bot.ask(discord.moderator, 'history', { member: discord.member });
  const older = first.reply.buttons.find((b) => b.label === 'Older');
  assert.ok(older);
  const second = discord.press(discord.moderator, older.id, first.token);
  await until('the older page', () => /case 2\./.test(bot.text(second) ?? ''));
  const button = voids(replyTo(bot, second)?.buttons ?? []).at(-1);
  assert.ok(button);
  discord.press(discord.moderator, button.id, second);
  await until('the mark', () => /voided/.test(bot.text(second) ?? ''));
  assert.match(bot.text(second) ?? '', /voided.*: case 1\./);
  assert.doesNotMatch(bot.text(second) ?? '', /case 10\./);
});

test('S16.3 a warning of a member who ranks above the bot can be voided', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  await warn(bot, 'before the role');
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 3) });
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.helperRole, 'Helper', 2) });
  discord.memberRoles.set(discord.moderator, [discord.moderatorRole]);
  discord.memberRoles.set(discord.member, [discord.helperRole]);
  discord.memberRoles.set(discord.botId, []);
  discord.dispatch('GUILD_MEMBER_UPDATE', { guild_id: discord.guildId, user: { id: discord.botId }, roles: [] });
  // The bot could not act on this member, and can still put the record right.
  assert.match((await said(bot, 'warn', { member: discord.member, reason: 'no' })).text, /ranks equal to or above me|I need/);
  const web = await dashboard(bot);
  const answer = await web.post(`/warnings/${id(bot, 'before the role')}/void`);
  assert.equal(answer.status, 200);
});

test('S16.3 with moderation off the history is read, and nothing is offered to void', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  await warn(bot, 'earlier');
  discord.rolePermissions.set(discord.moderatorRole, view | timeoutMembers | manageServer);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
  assert.match((await said(bot, 'feature', { feature: 'moderation', state: 'off' })).text, /Moderation is now off/);
  const shown = await bot.ask(discord.moderator, 'history', { member: discord.member });
  assert.match(shown.reply.text, /earlier/);
  assert.equal(numbered(shown.reply.text), 0);
  assert.deepEqual(voids(shown.reply.buttons), []);
  assert.match((await said(bot, 'warn', { member: discord.member, reason: 'now' })).text, /Moderation is turned off/);
  const answer = await (await dashboard(bot)).post(`/warnings/${id(bot, 'earlier')}/void`);
  assert.equal(answer.body.code, 'featureOff');
});

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const banSent = ({ discord }: Running) => discord.requests.filter((r) => r.method !== 'GET' && /^\/guilds\/\d+\/bans\/\d+$/.test(r.path));
const pending = (bot: Running) => query(bot, 'SELECT member_id, due_at, attempts FROM pending_unban');
const ban = async (bot: Running, options: Record<string, string> = {}, user: Snowflake = bot.discord.moderator) =>
  (await said(bot, 'ban', { member: bot.discord.member, ...options }, user)).text;
/** Lets this much time pass on Discord's side. The bot learns the time from the next interaction. */
async function later(bot: Running, ms: number): Promise<void> {
  bot.discord.advance(ms);
  await said(bot, 'history', {});
}
const lifted = (bot: Running) => until('the ban to be lifted', () => !bot.discord.bans.has(bot.discord.member), 10_000);
const logged = (bot: Running, summary: string) => entries(bot).filter((one) => one.summary === summary).length;

test('S17.1 a ban for a minute shows its end in Discord and is lifted when it has passed', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const before = discord.now();
  assert.match(await ban(bot, { duration: '1m', reason: 'spam' }), new RegExp(`^Banned <@${discord.member}> for 1 minute\\. I will lift the ban <t:\\d+:f>\\.$`));
  assert.match(discord.bans.get(discord.member) ?? '', /^spam, until \d{4}-\d\d-\d\d \d\d:\d\d UTC \(ref [0-9a-z]{10}\)$/);
  const due = pending(bot)[0]?.due_at as number;
  assert.ok(due - before > 50_000 && due - before < 70_000, String(due - before));

  await later(bot, 30_000);
  await new Promise((done) => setTimeout(done, 100));
  assert.equal(discord.bans.has(discord.member), true, 'not before its end');
  await later(bot, 31_000);
  await lifted(bot);
  await until('the record', () => records(bot)[1]?.state === 'applied' && pending(bot).length === 0);
  assert.deepEqual(records(bot), [
    { kind: 'ban', state: 'applied', member_id: discord.member, actor_id: discord.moderator, reason: 'spam', duration_ms: minute },
    { kind: 'unban', state: 'applied', member_id: discord.member, actor_id: null, reason: '', duration_ms: null },
  ]);
  assert.equal(logged(bot, 'A member was banned'), 1);
  assert.equal(logged(bot, 'A temporary ban was lifted'), 1);
  assert.deepEqual(banSent(bot).map((r) => r.method), ['PUT', 'DELETE']);
});

test('S17.2 the end is saved before the ban is sent, and a ban that fails leaves none', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  let saved = 0;
  discord.intercept = (request) => {
    if (request.method !== 'PUT' || !request.path.includes('/bans/')) return null;
    saved = pending(bot).length;
    return { status: 403, body: { code: 50013, message: 'refused' } };
  };
  assert.match(await ban(bot, { duration: '1h' }), /would not let me do that.*Nothing was changed/);
  assert.equal(saved, 1);
  assert.deepEqual(pending(bot), []);
  assert.deepEqual(records(bot).map((one) => one.state), ['failed']);

  // Nobody knows whether this one happened, so the end stays.
  discord.intercept = (request) => (request.method === 'PUT' && request.path.includes('/bans/') ? { status: 500, body: {} } : null);
  assert.match(await ban(bot, { duration: '1h' }), /may or may not have been done/);
  assert.equal(pending(bot).length, 1);
  assert.deepEqual(records(bot).map((one) => one.state), ['failed', 'uncertain']);
});

test('S17.2 a program killed while banning keeps the end and finds out whether the ban is there', async (t) => {
  for (const happened of [true, false]) {
    await t.test(happened ? 'it is' : 'it is not', async (t) => {
      const bot = await running(t);
      const { discord, folder } = bot;
      await bot.stop();
      const run = await program(discord, folder);
      discord.intercept = (request) => (request.method === 'PUT' && request.path.includes('/bans/') ? new Promise(() => {}) : null);
      discord.command(discord.moderator, 'ban', { member: discord.member, duration: '1h' });
      await until('the ban', () => banSent(bot).length === 1, 20_000);
      await run.kill();
      assert.deepEqual(records(bot).map((one) => one.state), ['requested']);
      assert.equal(pending(bot).length, 1);
      if (happened) discord.bans.set(discord.member, banSent(bot)[0]?.reason ?? null);

      discord.intercept = () => null;
      discord.requests.length = 0;
      await bot.start();
      await until('the record to be settled', () => records(bot)[0]?.state === (happened ? 'applied' : 'uncertain'));
      await until('the end', () => pending(bot).length === (happened ? 1 : 0));
      assert.deepEqual(banSent(bot), [], 'not asked again');
    });
  }
});

test('S17.3 a second ban changes the end or removes it, and sends nothing', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  await ban(bot, { duration: '1h', reason: 'first' });
  const shown = discord.bans.get(discord.member);
  const end = () => pending(bot)[0]?.due_at as number;
  const first = end();

  assert.match(await ban(bot, { duration: '2d' }), /was already banned by me\. I will now lift it <t:\d+:f>\. Discord's ban list still shows the first reason and end\./);
  assert.ok(end() - first > 2 * day - 2 * hour);
  assert.match(await ban(bot), /was already banned by me\. The ban is now permanent\./);
  assert.deepEqual(pending(bot), []);
  // A permanent ban of the bot's own is still the bot's own.
  assert.match(await ban(bot, { duration: '5m' }), /was already banned by me\. I will now lift it/);
  assert.equal(pending(bot).length, 1);
  assert.equal(discord.bans.get(discord.member), shown);
  assert.equal(banSent(bot).length, 1);
  assert.equal(logged(bot, 'The end of a ban was changed'), 2);
  assert.equal(logged(bot, 'A ban was made permanent'), 1);

  await later(bot, 6 * minute);
  await lifted(bot);
});

test('S17.4 a ban that someone else placed is left as it is', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  for (const theirs of ['placed by hand', null]) {
    discord.bans.set(discord.member, theirs);
    for (const options of [{}, { duration: '1h' }] as Record<string, string>[]) {
      assert.match(await ban(bot, options), /already banned, and not by me.*Nothing was changed/);
    }
    assert.equal(discord.bans.get(discord.member), theirs);
  }
  assert.deepEqual(banSent(bot), []);
  assert.deepEqual(records(bot), []);
  assert.deepEqual(pending(bot), []);
});

test('S17.5 a ban placed again by hand is still there after the end, and the log says so', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  await ban(bot, { duration: '1m' });
  discord.bans.set(discord.member, 'again, by hand');
  await later(bot, 2 * minute);
  await until('the log entry', () => logged(bot, 'A ban that someone else placed was left in place') === 1);
  assert.equal(discord.bans.get(discord.member), 'again, by hand');
  assert.deepEqual(pending(bot), []);
  assert.deepEqual(banSent(bot).map((r) => r.method), ['PUT']);
});

test('S17.6 a ban that ended while the bot was off is lifted at the next start', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  await ban(bot, { duration: '1m' });
  await bot.stop();
  discord.advance(hour);
  await bot.start();
  await lifted(bot);
});

test('S17.6 a refused lift is tried hourly, and logged the first time and then daily', async (t) => {
  // An hour passes here in a moment, so the wait after many refusals must be as short.
  const bot = await running(t, { second: 5, refusals: 50 });
  const { discord } = bot;
  await ban(bot, { duration: '1m' });
  discord.intercept = (request) => (request.method === 'DELETE' && request.path.includes('/bans/') ? { status: 403, body: { code: 50013, message: 'refused' } } : null);
  const tried = (times: number) => until(`${times} attempts`, () => pending(bot)[0]?.attempts === times, 10_000);
  const failures = () => logged(bot, 'A temporary ban could not be lifted');
  await later(bot, 2 * minute);
  await tried(1);
  await later(bot, 30 * minute);
  await new Promise((done) => setTimeout(done, 100));
  assert.equal(banSent(bot).filter((r) => r.method === 'DELETE').length, 1, 'not again within the hour');
  assert.equal(failures(), 1);

  await later(bot, 31 * minute);
  await tried(2);
  for (let times = 3; times <= 24; times += 1) {
    await later(bot, hour + minute);
    await tried(times);
  }
  assert.equal(failures(), 1);
  await later(bot, hour + minute);
  await tried(25);
  assert.equal(failures(), 2);
  assert.deepEqual(records(bot).map((one) => one.kind), ['ban'], 'an attempt that changed nothing is not kept');

  discord.intercept = () => null;
  await later(bot, hour + minute);
  await lifted(bot);
  await until('the record', () => records(bot)[1]?.state === 'applied' && pending(bot).length === 0);
});

test('S17.6 a lift with no clear answer is kept in the history, and logged no more often than a refusal', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  await ban(bot, { duration: '1m' });
  discord.intercept = (request) => (request.method === 'DELETE' && request.path.includes('/bans/') ? { status: 500, body: {} } : null);
  for (let times = 1; times <= 3; times += 1) {
    await later(bot, hour + minute);
    await until(`${times} attempts`, () => pending(bot)[0]?.attempts === times, 10_000);
  }
  assert.equal(logged(bot, 'A temporary ban may not have been lifted'), 1);
  assert.equal(logged(bot, 'A temporary ban could not be lifted'), 0);
  assert.deepEqual(records(bot).map((one) => one.state), ['applied', 'uncertain', 'uncertain', 'uncertain']);
});

test('S17 a stop does not wait for every ban that is due', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  for (const member of ['901', '902', '903']) await ban(bot, { member, duration: '1m' });
  await bot.stop();
  discord.advance(hour);
  let looked = 0;
  discord.intercept = async (request) => {
    if (request.method !== 'GET' || !request.path.includes('/bans/')) return null;
    looked += 1;
    await new Promise((done) => setTimeout(done, 500));
    return null;
  };
  await bot.start();
  await until('the first lift', () => looked === 1, 10_000);
  await bot.stop();
  assert.equal(looked, 1);
  assert.equal(discord.bans.size, 2);
});

test('S17.7 a permanent ban stays, and a duration under 1 minute or over 5 years is refused', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  for (const duration of ['59s', '1827d', 'a while']) {
    assert.equal(await ban(bot, { duration }), 'Give a `duration` from 1 minute to 5 years (1826 days), like `30m` or `7d`, or none to ban for good. Nothing was done.', duration);
  }
  assert.deepEqual(banSent(bot), []);
  assert.deepEqual(records(bot), []);

  assert.equal(await ban(bot, { reason: 'for good' }), `Banned <@${discord.member}> for good.`);
  assert.match(discord.bans.get(discord.member) ?? '', /^for good \(ref [0-9a-z]{10}\)$/);
  assert.deepEqual(pending(bot), []);
  await later(bot, 2000 * day);
  await new Promise((done) => setTimeout(done, 100));
  assert.equal(discord.bans.has(discord.member), true);

  assert.match((await said(bot, 'ban', { member: '999', duration: '1826d' })).text, /^Banned <@999> for /, 'someone who is not in the server can be banned');
});

test('S17 the dashboard bans for good or for a time, with the same refusals', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const web = await dashboard(bot);
  const post = async (member: Snowflake, body: object) => {
    const got = await web.post(`/members/${member}/ban`, body);
    return { status: got.status, code: got.body.code as string | undefined, body: got.body };
  };
  assert.deepEqual((await post(discord.member, { durationMs: 1000 })).code, 'invalidDuration');
  assert.deepEqual((await post(discord.member, { durationMs: 'long' })).code, 'invalidDuration');
  assert.deepEqual((await post(peer, {})).code, 'actorOutranked');
  discord.bans.set('999' as Snowflake, 'by hand');
  assert.deepEqual([(await post('999' as Snowflake, {})).status, (await post('999' as Snowflake, {})).code], [409, 'alreadyBanned']);
  assert.deepEqual(banSent(bot), []);

  const made = await post(discord.member, { durationMs: hour, reason: 'from the web' });
  assert.deepEqual([made.status, made.body.kind, made.body.standing, made.body.durationMs], [200, 'ban', false, hour]);
  const again = await post(discord.member, {});
  assert.deepEqual([again.status, again.body.standing, again.body.durationMs], [200, true, null]);
  assert.deepEqual(pending(bot), []);

  const page = browser(bot);
  await page.signIn(discord.moderator, [discord.guildId]);
  assert.ok(JSON.parse((await page.open(`/api/servers/${discord.guildId}`)).text).may.includes('ban'));
});

const inAnHour = { kind: 'timeout', durationMs: hour };
const banForGood = { kind: 'ban', durationMs: null };
/** One signed-in browser for each person: signing in over and over is turned away. */
const signedIn = new WeakMap<Running, Map<Snowflake, ReturnType<typeof browser>>>();
async function personOf(bot: Running, user: Snowflake) {
  const known = signedIn.get(bot) ?? new Map<Snowflake, ReturnType<typeof browser>>();
  signedIn.set(bot, known);
  let page = known.get(user);
  if (!page) {
    page = browser(bot);
    await page.signIn(user, [bot.discord.guildId]);
    known.set(user, page);
  }
  return page;
}
/** Saves what warnings lead to, through the dashboard; the owner unless someone else is named. */
async function rule(bot: Running, value: object | null, user: Snowflake = owner) {
  const at = `/api/servers/${bot.discord.guildId}/settings`;
  // Read by the owner, so that someone who may not change the settings still gets as far as trying.
  const { revision } = (JSON.parse((await (await personOf(bot, owner)).open(at)).text) as { moderation: { revision: number } }).moderation;
  const answer = await (await personOf(bot, user)).open(`${at}/moderation`, {
    method: 'PUT', headers: { origin: 'http://localhost:8080', 'content-type': 'application/json' }, body: { enabled: true, config: { rule: value }, revision },
  });
  return { status: answer.status, body: JSON.parse(answer.text) };
}
const punishments = (bot: Running) => query(bot, "SELECT id, kind, state, actor_id, automatic, caused_by FROM moderation_action WHERE kind <> 'warn' ORDER BY id")
  .map((row) => ({ ...row }) as { id: string; kind: string; state: string; actor_id: string | null; automatic: number; caused_by: string | null });
const states = (bot: Running) => punishments(bot).map((one) => `${one.kind} ${one.state}`);
/** Takes a right from the moderators alone: the bot shares their role until it is given one of its own, with what they had. */
function moderatorsLose(bot: Running, right: bigint) {
  const { discord } = bot;
  const had = discord.rolePermissions.get(discord.moderatorRole) ?? 0n;
  discord.rolePermissions.set(discord.helperRole, had);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.helperRole, 'Helper', 2) });
  discord.memberRoles.set(discord.botId, [discord.helperRole]);
  discord.dispatch('GUILD_MEMBER_UPDATE', { guild_id: discord.guildId, user: { id: discord.botId }, roles: [discord.helperRole] });
  moderatorsMay(bot, had & ~right);
}
const withoutBan = (bot: Running) => moderatorsLose(bot, banMembers);

test('S18.1 the warning that reaches the number gives the punishment, and so does each one after it', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  for (const reason of ['a', 'b', 'c']) await warn(bot, reason);
  assert.deepEqual(punishments(bot), [], 'no rule, nothing happens');
  assert.deepEqual(sent(bot), []);
  query(bot, 'DELETE FROM moderation_action');

  assert.equal((await rule(bot, { warnings: 3, punishment: inAnHour })).status, 200);
  await warn(bot, 'one');
  await warn(bot, 'two');
  assert.deepEqual(sent(bot), []);
  assert.equal(await warn(bot, 'three'), `Warned <@${discord.member}>. They now have 3 active warnings. That called for a timeout for 1 hour, and it was done.`);
  const [given] = punishments(bot);
  assert.deepEqual([given?.kind, given?.state, given?.actor_id, given?.automatic, given?.caused_by], ['timeout', 'applied', null, 1, id(bot, 'three')]);
  assert.equal(sent(bot).length, 1);
  assert.ok(discord.timeouts.has(discord.member));
  assert.equal(logged(bot, 'A member was timed out'), 1);

  await warn(bot, 'four');
  assert.deepEqual(states(bot), ['timeout applied', 'timeout applied']);
  assert.equal(sent(bot).length, 2);
  assert.match((await said(bot, 'history', { member: discord.member })).text, /Timeout for 1 hour of <@\d+> by me, automatically \(done\): 4 active warnings/);
});

test('S18.2 two warnings at the same moment cause one punishment', async (t) => {
  const bot = await running(t);
  await rule(bot, { warnings: 3, punishment: inAnHour });
  await warn(bot, 'first');
  // Each counts itself in, so only one of the two can be the third.
  await Promise.all([warn(bot, 'one'), warn(bot, 'two')]);
  assert.deepEqual(states(bot), ['timeout applied']);
  assert.equal(sent(bot).length, 1);
});

test('S18.3 a ban is not sent for someone who may not ban: it waits, and the log asks for someone who may', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  await rule(bot, { warnings: 3, punishment: banForGood });
  withoutBan(bot);
  await warn(bot, 'one');
  await warn(bot, 'two');
  assert.match(await warn(bot, 'three'), /They now have 3 active warnings\. A ban is now waiting: someone who may give it can apply or dismiss it from `\/history`\.$/);
  assert.deepEqual(banSent(bot), []);
  assert.equal(discord.bans.has(discord.member), false);
  assert.deepEqual(states(bot), ['ban due']);
  assert.equal(records(bot).filter((one) => one.kind === 'warn').length, 3);
  assert.deepEqual(entries(bot).find((one) => one.summary.startsWith('A punishment is waiting'))?.details,
    { member: discord.member, punishment: 'ban', needs: 'Ban Members, to apply or dismiss it from /history or the dashboard' });
});

test('S18.4 someone who may ban applies it and is recorded; someone who may not is refused', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  await rule(bot, { warnings: 1, punishment: banForGood });
  withoutBan(bot);
  await warn(bot, 'once');
  const waiting = String(punishments(bot)[0]?.id);

  const mine = await said(bot, 'history', { member: discord.member });
  assert.match(mine.text, /Ban of <@\d+> for too many warnings \(waiting\)/);
  assert.deepEqual(mine.buttons.map((one) => one.label).filter((label) => /Apply|Dismiss/.test(label)), []);
  const web = await dashboard(bot);
  for (const what of ['apply', 'dismiss']) {
    const refused = await web.post(`/punishments/${waiting}/${what}`);
    assert.deepEqual([refused.status, refused.body.code], [403, 'actorMissing'], what);
  }
  assert.deepEqual(banSent(bot), []);

  const listed = await bot.ask(owner, 'history', { member: discord.member });
  const apply = listed.reply.buttons.find((b) => b.label === 'Apply 2');
  assert.ok(apply, listed.reply.text);
  discord.press(owner, apply.id, listed.token);
  await until('the ban', () => discord.bans.has(discord.member), 10_000);
  await until('the record', () => states(bot)[0] === 'ban applied');
  assert.equal(punishments(bot)[0]?.actor_id, owner);

  const again = await (await dashboard(bot, owner)).post(`/punishments/${waiting}/apply`);
  assert.deepEqual([again.status, again.body.code], [409, 'notDue']);
  assert.equal(banSent(bot).length, 1);
});

test('S18.4 it can be dismissed from the dashboard, and applied from there', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  await rule(bot, { warnings: 1, punishment: { kind: 'kick' } });
  moderatorsLose(bot, kickMembers);
  await warn(bot, 'once');
  const web = await dashboard(bot, owner);
  const dismissed = await web.post(`/punishments/${punishments(bot)[0]?.id}/dismiss`);
  assert.deepEqual([dismissed.status, dismissed.body.state, dismissed.body.actor], [200, 'withdrawn', owner]);
  assert.deepEqual(sent(bot), []);
  assert.equal(logged(bot, 'A waiting punishment was dismissed'), 1);

  await warn(bot, 'twice');
  const applied = await web.post(`/punishments/${punishments(bot)[1]?.id}/apply`);
  assert.deepEqual([applied.status, applied.body.state, applied.body.actor, applied.body.kind], [200, 'applied', owner, 'kick']);
  assert.equal(discord.memberRoles.has(discord.member), false);
});

test('S18.5 a member has one waiting punishment, withdrawn when voiding leaves too few warnings', async (t) => {
  const bot = await running(t);
  await rule(bot, { warnings: 3, punishment: banForGood });
  withoutBan(bot);
  for (const reason of ['one', 'two', 'three', 'four']) await warn(bot, reason);
  assert.deepEqual(states(bot), ['ban due']);

  const web = await dashboard(bot);
  await web.post(`/warnings/${id(bot, 'four')}/void`);
  assert.deepEqual(states(bot), ['ban due'], 'three are left, which still calls for it');
  await web.post(`/warnings/${id(bot, 'three')}/void`);
  assert.deepEqual(states(bot), ['ban withdrawn']);
  assert.equal(logged(bot, 'A waiting punishment was withdrawn'), 1);
});

test('S18.5 a later warning by someone who may ban applies it in place of the waiting one', async (t) => {
  const bot = await running(t);
  await rule(bot, { warnings: 1, punishment: banForGood });
  withoutBan(bot);
  await warn(bot, 'once');
  await warn(bot, 'twice', owner);
  assert.deepEqual(states(bot), ['ban withdrawn', 'ban applied']);
  assert.equal(banSent(bot).length, 1);
  assert.equal(logged(bot, 'A waiting punishment was withdrawn'), 1);
});

test('S18.5 a warning by someone who could not dismiss the waiting ban leaves it waiting', async (t) => {
  const bot = await running(t);
  await rule(bot, { warnings: 1, punishment: banForGood });
  withoutBan(bot);
  await warn(bot, 'once');
  await rule(bot, { warnings: 1, punishment: inAnHour });
  await warn(bot, 'twice');
  assert.deepEqual(states(bot), ['ban due', 'timeout applied']);
});

test('what warnings call for never brings the end of a ban forward', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  await rule(bot, { warnings: 1, punishment: { kind: 'ban', durationMs: 86_400_000 } });
  withoutBan(bot);
  await warn(bot, 'once');
  await ban(bot, {}, owner);
  const web = await dashboard(bot, owner);
  const applied = await web.post(`/punishments/${punishments(bot)[0]?.id}/apply`);
  assert.deepEqual([applied.status, applied.body.state], [200, 'applied']);
  assert.deepEqual(pending(bot), [], 'it stays for good');
  assert.equal(discord.bans.has(discord.member), true);
  assert.equal(banSent(bot).length, 1);
});

test('S18.6 a rule that bans takes Manage Server and Ban Members, to make it and to take it away', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const all = discord.rolePermissions.get(discord.moderatorRole) ?? 0n;
  const bans = { warnings: 3, punishment: banForGood };

  assert.equal((await rule(bot, bans, discord.moderator)).status, 403, 'no Manage Server');
  moderatorsMay(bot, (all | manageServer) & ~banMembers);
  const refused = await rule(bot, bans, discord.moderator);
  assert.deepEqual([refused.status, refused.body.message], [403, 'A rule that bans can only be changed by someone with Ban Members. Nothing was changed.']);
  assert.equal((await rule(bot, { warnings: 3, punishment: inAnHour }, discord.moderator)).status, 200);
  assert.equal((await rule(bot, bans)).status, 200);
  assert.equal((await rule(bot, null, discord.moderator)).status, 403, 'nor to take it away');
  moderatorsMay(bot, all | manageServer);
  assert.equal((await rule(bot, null, discord.moderator)).status, 200);
  assert.equal((await rule(bot, bans, discord.moderator)).status, 200);

  for (const wrong of [{ warnings: 0, punishment: banForGood }, { warnings: 51, punishment: banForGood }, { warnings: 3, punishment: { kind: 'timeout', durationMs: null } }, { warnings: 3, punishment: { kind: 'warn' } }]) {
    assert.equal((await rule(bot, wrong)).status, 400, JSON.stringify(wrong));
  }
});
