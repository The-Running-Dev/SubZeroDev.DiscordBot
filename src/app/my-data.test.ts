import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import type { Snowflake } from '../core/index.ts';
import { begin, program, until } from '../testing/bot.ts';
import { browser, type Running } from '../testing/browser.ts';
import type { GivenOptions } from '../testing/discord.ts';
import { openPage } from '../testing/page.ts';

const owner = '700' as Snowflake;
const other = '600' as Snowflake;
const headers = { origin: 'http://localhost:8080' };
const manageChannels = 1n << 4n;
const manageServer = 1n << 5n;
const view = 1n << 10n;
const manageMessages = 1n << 13n;
const banMembers = 1n << 2n;
const timeoutMembers = 1n << 40n;

/** The bot with levels on, a moderator who may do everything used here, a member and someone else. */
async function running(t: TestContext) {
  const bot = await begin(t);
  const { discord, ask, text } = bot;
  const may = (discord.rolePermissions.get(discord.moderatorRole) ?? 0n) | manageChannels | manageServer | view | manageMessages | banMembers | timeoutMembers;
  discord.rolePermissions.set(discord.moderatorRole, may);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
  discord.memberRoles.set(owner, []);
  discord.memberRoles.set(other, []);
  await ask(owner, 'feature', { feature: 'levels', state: 'on' });

  /** Uses a command and, if it asks first, confirms; answers the last words said. */
  const done = async (user: Snowflake, command: string, options: GivenOptions, expected: RegExp) => {
    const { token, confirm, reply } = await ask(user, command, options);
    const answer = confirm === '' ? { token, reply: reply.text } : { token: discord.press(user, confirm, token), reply: '' };
    if (confirm !== '') await until(`/${command} to finish`, () => expected.test(text(answer.token) ?? text(token) ?? ''), 10_000);
    else assert.match(answer.reply, expected);
  };
  /** `/my-data delete`, pressed through. */
  const forget = async (user: Snowflake) => {
    const { token, reply } = await ask(user, 'my-data delete');
    const button = reply.buttons.find((one) => one.id === 'mydata:delete');
    assert.ok(button, reply.text);
    const pressed = discord.press(user, button.id, token);
    return () => until('the deletion', () => /is deleted/.test(text(pressed) ?? text(token) ?? ''), 10_000);
  };
  return { ...bot, done, forget };
}

function query(bot: Running, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(join(bot.folder.path, 'bot.sqlite'));
  try {
    return db.prepare(sql).all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

/** The tables that hold this ID. Only text is looked at, since a number such as a time can happen to contain it. */
function holding(bot: Running, id: Snowflake): string[] {
  const named = new RegExp(`(?<![0-9])${id}(?![0-9])`);
  return query(bot, "SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => String(row.name))
    .filter((table) => query(bot, `SELECT * FROM "${table}"`).some((row) => Object.values(row).some((value) => typeof value === 'string' && named.test(value))))
    .sort();
}

const warnings = (bot: Running) => query(bot, "SELECT member_id, actor_id FROM moderation_action WHERE kind = 'warn' ORDER BY id");
const xpOf = (bot: Running, user: Snowflake) => query(bot, `SELECT xp FROM member_xp WHERE user_id = '${user}'`)[0]?.xp;

async function signedIn(bot: Running, user: Snowflake) {
  const person = browser(bot);
  assert.equal((await person.signIn(user)).status, 303);
  return person;
}
const held = async (person: ReturnType<typeof browser>) => ((await person.open('/api/me/data')).json() as { servers: Record<string, unknown>[] }).servers;

/** A request held back until it is let go. */
function heldBack(bot: Running, which: (method: string, path: string) => boolean) {
  let release = () => {};
  const gate = new Promise<null>((done) => {
    release = () => done(null);
  });
  let held = 0;
  bot.discord.intercept = (request) => {
    if (!which(request.method, request.path)) return null;
    held++;
    return gate;
  };
  return { release, held: () => held };
}

test('S26.1 after /my-data delete the ID is in no table for that server', async (t) => {
  const bot = await running(t);
  const { discord, done, forget, confirmed, report } = bot;
  const { member, moderator } = discord;
  discord.say(member);
  discord.say(moderator);
  discord.say(other);
  await until('XP', () => xpOf(bot, other) !== undefined);
  await done(moderator, 'warn', { member, reason: 'too loud' }, /warned/i);
  await done(moderator, 'warn', { member: other, reason: 'too quiet' }, /warned/i);
  discord.post(2, { by: { id: moderator } });
  await report(await confirmed({ user: member }));
  await done(moderator, 'schedule add', { 'every-hours': 1 }, /^Saved\./);
  await signedIn(bot, member);
  assert.ok(holding(bot, member).includes('member_xp'));
  assert.ok(holding(bot, moderator).includes('schedule'));

  const before = { xp: xpOf(bot, other), warnings: warnings(bot).filter((one) => one.member_id === other) };
  await (await forget(member))();
  // The sign-in is not held for one server, so it stays.
  assert.deepEqual(holding(bot, member), ['dashboard_session']);
  // S26.7: nothing of anyone else's has changed.
  assert.equal(xpOf(bot, other), before.xp);
  assert.deepEqual(warnings(bot), [{ member_id: other, actor_id: moderator }]);

  await (await forget(moderator))();
  assert.deepEqual(holding(bot, moderator), []);
  assert.deepEqual(warnings(bot), [{ member_id: other, actor_id: null }]);
  assert.equal(xpOf(bot, other), before.xp);

  // S26.6: the log says that it happened, and not to whom.
  const said = query(bot, "SELECT summary, details FROM log_entry WHERE kind = 'dataRequest'");
  assert.deepEqual(said, Array(2).fill({ summary: 'A member deleted their data', details: '{}' }));
});

test('S26.2 someone who is gone, or whose server removed the bot, sees what is held and deletes it', async (t) => {
  const bot = await running(t);
  const { discord, done } = bot;
  const { member, moderator } = discord;
  discord.say(member);
  discord.say(other);
  await until('XP', () => xpOf(bot, other) !== undefined);
  await done(moderator, 'warn', { member, reason: 'too loud' }, /warned/i);
  discord.memberRoles.delete(member);
  discord.leave(member);

  const person = await signedIn(bot, member);
  assert.deepEqual(await held(person), [{ guildId: discord.guildId, name: 'Server', xp: xpOf(bot, member), warnings: 1, punishments: 0, mentions: 1 }]);
  discord.removeBot(discord.guildId);
  await until('the server to be left', async () => (await held(person))[0]?.name === null);

  assert.equal((await person.open('/api/me/data', { method: 'DELETE' })).status, 403, 'no origin');
  assert.equal((await person.open('/api/me/data/nonsense', { method: 'DELETE', headers })).status, 404);
  assert.equal((await browser(bot).open('/api/me/data', { method: 'DELETE', headers })).status, 401);
  assert.ok(holding(bot, member).length > 0);

  assert.equal((await person.open('/api/me/data', { method: 'DELETE', headers })).status, 204);
  assert.deepEqual(holding(bot, member), []);
  assert.equal(person.cookies.size, 0);
  assert.equal((await person.open('/api/me/data')).status, 401);
  assert.ok(xpOf(bot, other) !== undefined);
});

test('S26.2 the page shows what is held and asks before it deletes', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  discord.say(discord.member);
  await until('XP', () => xpOf(bot, discord.member) !== undefined);
  const person = await signedIn(bot, discord.member);
  const page = await openPage(t, person, '#/my-data');
  assert.match(page.text, /My data.*Server.*XP.*0 warnings/s);

  await page.button('Delete for this server').click();
  assert.match(page.text, /cannot be undone/);
  assert.ok(xpOf(bot, discord.member) !== undefined, 'only asked so far');
  await page.button('Keep it').click();
  await page.button('Delete for this server').click();
  await page.button('Yes, delete for this server').click();
  await until('the page to be empty', () => /holds nothing about you/.test(page.text));
  assert.equal(xpOf(bot, discord.member), undefined);

  await page.button('Delete everything and sign out').click();
  await page.button('Yes, delete everything and sign out').click();
  await until('the sign-in page', () => /Sign in/.test(page.text));
  assert.deepEqual(holding(bot, discord.member), []);
});

test("S26.3 a clear of the person's messages stays theirs until it ends, then forgets them", async (t) => {
  const bot = await running(t);
  const { discord, forget, confirmed, report } = bot;
  const { member } = discord;
  discord.post(150);
  discord.post(5, { by: { id: other } });
  discord.post(150);
  const others = () => discord.messages.filter((one) => one.author.id === other).length;
  const slow = heldBack(bot, (method, path) => method !== 'GET' && path.startsWith(`/channels/${discord.channelId}/messages`));

  const token = await confirmed({ user: member });
  await until('the first deletion to be asked', () => slow.held() > 0);
  await (await forget(member))();
  const clear = () => query(bot, 'SELECT requested_by, filter, status FROM clear')[0];
  assert.equal(clear()?.status, 'running');
  assert.match(String(clear()?.filter), new RegExp(member));

  slow.release();
  await report(token);
  assert.equal(others(), 5);
  assert.match(String(clear()?.filter), /"erased"/);
  assert.deepEqual(holding(bot, member), []);
});

test('S26.4 a temporary ban still ends on time, and keeps no reason', async (t) => {
  const bot = await running(t);
  const { discord, done, ask } = bot;
  const { member, moderator } = discord;
  await done(moderator, 'ban', { member, duration: '1m', reason: 'spam' }, /^Banned/);
  const person = await signedIn(bot, member);
  assert.equal((await person.open('/api/me/data', { method: 'DELETE', headers })).status, 204);
  assert.deepEqual(holding(bot, member), ['pending_unban']);
  assert.doesNotMatch(JSON.stringify(query(bot, 'SELECT * FROM moderation_action')), /spam/);
  assert.equal(discord.bans.has(member), true);

  discord.advance(61_000);
  // The bot learns the time from the next interaction.
  await ask(moderator, 'history', {});
  await until('the ban to be lifted', () => !discord.bans.has(member), 10_000);
  await until('the ID to go', () => holding(bot, member).length === 0);
});

test('S26.5 a warning being given while the data is deleted leaves no record', async (t) => {
  const bot = await running(t);
  const { discord, forget, text } = bot;
  const { member, moderator } = discord;
  const slow = heldBack(bot, (method, path) => method === 'GET' && path === `/guilds/${discord.guildId}/members/${member}`);
  const warning = discord.command(moderator, 'warn', { member, reason: 'too loud' });
  await until('the warning to be under way', () => slow.held() > 0);
  const deleted = await forget(member);
  await new Promise((done) => setTimeout(done, 100));
  slow.release();
  await until('the warning', () => text(warning));
  await deleted();
  assert.deepEqual(warnings(bot), []);
  assert.deepEqual(holding(bot, member), []);
});

const soon = () => new Promise((done) => setTimeout(done, 300));

test('a clear previewed before the deletion cannot be confirmed after it', async (t) => {
  const bot = await running(t);
  const { discord, forget, ask } = bot;
  const { member, moderator } = discord;
  discord.say(member);
  await until('XP', () => xpOf(bot, member) !== undefined);
  discord.post(3, { by: { id: member } });
  const preview = await ask(moderator, 'clear', { user: member });
  await (await forget(member))();
  const late = discord.press(moderator, preview.confirm, preview.token);
  await until('the refusal', () => discord.replies.get(late)?.some((reply) => reply.text.includes('already used')));
  assert.deepEqual(query(bot, 'SELECT id FROM clear'), []);
  assert.deepEqual(holding(bot, member), []);
});

test('a schedule being saved leaves no trace of its maker who deletes their data', async (t) => {
  const bot = await running(t);
  const { discord, forget, ask, text } = bot;
  const { moderator } = discord;
  discord.say(moderator);
  await until('XP', () => xpOf(bot, moderator) !== undefined);
  const asked = await ask(moderator, 'schedule add', { 'every-hours': 1 });
  const slow = heldBack(bot, (method, path) => method === 'GET' && path === `/guilds/${discord.guildId}/members/${moderator}`);
  const pressed = discord.press(moderator, asked.confirm, asked.token);
  await until('the saving to be under way', () => slow.held() > 0);
  const deleted = await forget(moderator);
  await soon();
  slow.release();
  await deleted();
  await until('the schedule', () => /^Saved\./.test(text(pressed) ?? text(asked.token) ?? ''));
  assert.deepEqual(holding(bot, moderator), []);
});

test('a ban settled after a restart does not name a moderator who deleted their data', async (t) => {
  const bot = await running(t);
  const { discord, folder, forget } = bot;
  const { member, moderator } = discord;
  discord.say(moderator);
  await until('XP', () => xpOf(bot, moderator) !== undefined);
  await bot.stop();
  const run = await program(discord, folder);
  let sent: string | false = false;
  discord.intercept = (request) => {
    if (request.method !== 'PUT' || !request.path.includes('/bans/')) return null;
    sent = request.path;
    return new Promise(() => {});
  };
  discord.command(moderator, 'ban', { member, duration: '1h' });
  await until('the ban', () => sent, 20_000);
  await run.kill();
  // After the restart, Discord cannot say yet whether the ban is there.
  discord.intercept = (request) => (request.method === 'GET' && request.path.includes('/bans/') ? { status: 500, body: {} } : null);
  await bot.start();
  await soon();
  await (await forget(moderator))();
  assert.deepEqual(holding(bot, moderator), [], 'right after the deletion');
  discord.intercept = () => null;
  await until('the record to be settled', () => query(bot, 'SELECT state FROM moderation_action')[0]?.state !== 'requested', 20_000);
  await soon();
  assert.deepEqual(holding(bot, moderator), []);
});

test('an automatic role that fails leaves no trace of a member who deleted their data', async (t) => {
  const bot = await running(t);
  const { discord, forget } = bot;
  const [regular, botRole, newcomer] = ['801', '810', '901'] as Snowflake[] as [Snowflake, Snowflake, Snowflake];
  const addRole = (id: Snowflake, name: string, position: number) => {
    discord.extraRoles.push({ id, name, position, managed: false });
    discord.dispatch('GUILD_ROLE_CREATE', { guild_id: discord.guildId, role: discord.role(id, name, position) });
  };
  discord.rolePermissions.set(botRole, 1n << 28n);
  addRole(regular, 'Regular', 1);
  addRole(botRole, 'Bot', 10);
  discord.memberRoles.set(discord.botId, [discord.moderatorRole, botRole]);
  discord.updateMember(discord.botId);
  const person = await signedIn(bot, owner);
  const at = `/api/servers/${discord.guildId}/settings`;
  const revision = ((await person.open(at)).json() as { autoRoles: { revision: number } }).autoRoles.revision;
  const saved = await person.open(`${at}/autoRoles`, { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: { enabled: true, config: { roleIds: [regular] }, revision } });
  assert.equal(saved.status, 200, saved.text);

  let release = () => {};
  const gate = new Promise<{ status: number; body: unknown }>((done) => {
    release = () => done({ status: 403, body: { code: 50013, message: 'refused' } });
  });
  let held = 0;
  discord.intercept = (request) => {
    if (request.method !== 'PUT' || !request.path.includes('/roles/')) return null;
    held++;
    return gate;
  };
  discord.join(newcomer);
  await until('the role to be asked for', () => held > 0);
  discord.say(newcomer);
  await until('XP', () => xpOf(bot, newcomer) !== undefined);
  const deleted = await forget(newcomer);
  await soon();
  release();
  await deleted();
  await until('the log entry', () => query(bot, "SELECT 1 FROM log_entry WHERE kind = 'problem'").length > 0);
  assert.deepEqual(holding(bot, newcomer), []);
});

test('a preview being made while the person it names deletes their data cannot be confirmed', async (t) => {
  const bot = await running(t);
  const { discord, forget } = bot;
  const { member, moderator } = discord;
  discord.say(member);
  await until('XP', () => xpOf(bot, member) !== undefined);
  const slow = heldBack(bot, (method, path) => method === 'GET' && path.endsWith(`/members/${moderator}`));
  const asked = discord.command(moderator, 'clear', { user: member });
  await until('the preview to be under way', () => slow.held() > 0);
  const deleted = await forget(member);
  await soon();
  slow.release();
  await deleted();
  const question = await until('the question', () => discord.replies.get(asked)?.find((reply) => reply.buttons.length > 0));
  const late = discord.press(moderator, question.buttons[0]!.id, asked);
  await until('the refusal', () => discord.replies.get(late)?.some((reply) => reply.text.includes('already used')));
  assert.deepEqual(query(bot, 'SELECT id FROM clear'), []);
});
