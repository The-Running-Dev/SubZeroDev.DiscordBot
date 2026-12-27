import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { Snowflake } from '../core/index.ts';
import { begin, program, until } from '../testing/bot.ts';
import type { FakeDiscord, GivenOptions } from '../testing/discord.ts';

const bits = { channels: 1n << 4n, server: 1n << 5n, manage: 1n << 13n, threads: 1n << 34n };
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const hourly: GivenOptions = { 'every-hours': 1 };

/** Gives moderators, and with them the bot, what these permission bits allow as well. */
function allow(discord: FakeDiscord, more: bigint): void {
  discord.rolePermissions.set(discord.moderatorRole, (discord.rolePermissions.get(discord.moderatorRole) ?? 0n) | more);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
}

async function scheduling(t: TestContext) {
  const bot = await begin(t);
  const { discord, folder, ask, text } = bot;
  allow(discord, bits.server);
  const query = (sql: string): Record<string, unknown>[] => {
    const db = new DatabaseSync(join(folder.path, 'bot.sqlite'));
    try {
      return db.prepare(sql).all().map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  };
  const schedules = () => query('SELECT * FROM schedule ORDER BY id');
  const clears = () => query("SELECT * FROM clear WHERE source = 'schedule' ORDER BY id");
  const entries = () => query('SELECT * FROM log_entry ORDER BY id');
  /** Sets up a schedule and confirms it. */
  const add = async (options: GivenOptions = hourly) => {
    const { token, confirm, reply } = await ask(discord.moderator, 'schedule add', options);
    assert.notEqual(confirm, '', reply.text);
    discord.press(discord.moderator, confirm, token);
    await until('the schedule', () => /^Saved\./.test(text(token) ?? ''));
    return reply.text;
  };
  /** The answer to setting up a schedule that is refused. */
  const refused = async (options: GivenOptions, user = discord.moderator) => {
    const { reply, confirm } = await ask(user, 'schedule add', options);
    assert.equal(confirm, '', reply.text);
    return reply.text;
  };
  const list = async () => (await ask(discord.moderator, 'schedule list')).reply.text;
  /** Lets this much time pass on Discord's side. The bot learns the time from the next interaction. */
  const later = async (ms: number) => {
    discord.advance(ms);
    await list();
  };
  /** Waits until this many scheduled clears have ended. */
  const ran = (count: number) => until(`${count} scheduled clears`, () => {
    const all = clears();
    return all.length >= count && all.every((clear) => clear.finished_at !== null);
  }, 10_000);
  /** Gives `pause`, `resume` or `remove` and presses the button of the schedule. */
  const change = async (what: 'pause' | 'resume' | 'remove', at = 0) => {
    const { token, reply } = await ask(discord.moderator, `schedule ${what}`);
    const button = reply.buttons[at];
    assert.ok(button, reply.text);
    discord.press(discord.moderator, button.id, token);
    await until('the change', () => (text(token) ?? '') !== reply.text);
    return text(token) ?? '';
  };
  /** Turns the feature of clearing on or off, as `/feature` does. */
  const clearing = async (on: boolean) => {
    const { reply } = await ask(discord.moderator, 'feature', { feature: 'clearing', state: on ? 'on' : 'off' });
    assert.match(reply.text, /Clearing is now/);
  };
  return { ...bot, query, schedules, clears, entries, add, refused, list, later, ran, change, clearing };
}

test('S13.1: a schedule shows the channels and warnings, saves nothing until confirmed, then clears without asking', async (t) => {
  const { discord, ask, schedules, clears, add, later, ran } = await scheduling(t);
  discord.post(3, { daysOld: 1 });
  const { reply } = await ask(discord.moderator, 'schedule add', hourly);
  for (const part of [/<#200>/, /every hour/i, /threads/i, /[Pp]inned/]) assert.match(reply.text, part);
  assert.ok(reply.private);
  assert.deepEqual(reply.buttons.map((button) => button.label), ['Confirm', 'Cancel']);
  await later(2 * hour);
  await wait(100);
  assert.deepEqual([schedules().length, clears().length, discord.messages.length], [0, 0, 3]);

  await add();
  await wait(100);
  assert.equal(discord.messages.length, 3, 'nothing goes before the due time');
  await later(61 * minute);
  await ran(1);
  assert.equal(discord.messages.length, 0);
  assert.equal(clears()[0]?.confirmation, null);
  discord.post(2);
  await later(61 * minute);
  await ran(2);
  assert.equal(discord.messages.length, 0);
});

test('S13.1: Confirm after 15 minutes, or by someone else, saves nothing', async (t) => {
  const { discord, ask, text, schedules } = await scheduling(t);
  const first = await ask(discord.moderator, 'schedule add', hourly);
  assert.notEqual(first.confirm, '', first.reply.text);
  discord.press(discord.member, first.confirm, first.token);
  await until('the refusal', () => text(first.token, 1));
  discord.advance(15 * minute);
  discord.press(discord.moderator, first.confirm, first.token);
  await until('the second refusal', () => text(first.token, 2));
  assert.equal(schedules().length, 0);
});

test('S13.2: after 5 hours offline an hourly schedule creates one clear, and is next due in the future', async (t) => {
  const { discord, stop, start, schedules, clears, add, ran } = await scheduling(t);
  await add();
  await stop();
  discord.post(3);
  // Not on the hour: after a restart the bot knows the time only to the second, and a run could still be a moment ahead.
  discord.advance(5 * hour + 30 * minute);
  await start();
  await ran(1);
  await wait(200);
  assert.equal(clears().length, 1);
  assert.equal(discord.messages.length, 0);
  assert.ok((schedules()[0]?.next_due_at as number) > discord.now());
});

const ids = (discord: FakeDiscord) => discord.messages.map((message) => message.id);

for (const moment of ['before the first request of the run', 'when the run first reads the channel', 'when the run first deletes']) {
  test(`S13.3: killed ${moment} and restarted, there is one clear for that run`, async (t) => {
    const { discord, folder, stop, start, schedules, clears, add, ran } = await scheduling(t);
    await add();
    await stop();
    discord.post(3, { daysOld: 1 });
    discord.advance(61 * minute);
    let running: Awaited<ReturnType<typeof program>> | null = null;
    discord.intercept = async (request) => {
      const reading = request.method === 'GET' && request.path.startsWith(`/channels/${discord.channelId}/`);
      const deleting = request.method === 'DELETE' || request.path.endsWith('/bulk-delete');
      if (running && !running.killed() && (moment.endsWith('reads the channel') ? reading : moment.endsWith('deletes') && deleting)) await running.kill();
      return null;
    };
    running = await program(discord, folder, { tickEvery: moment.startsWith('before') ? 3_600_000 : 200 });
    if (moment.startsWith('before')) await running.kill();
    await running.gone;
    discord.intercept = () => null;
    assert.equal(ids(discord).length, 3);
    assert.equal(clears().length, moment.startsWith('before') ? 0 : 1);

    await start();
    await ran(1);
    await wait(200);
    assert.equal(clears().length, 1);
    assert.equal(discord.messages.length, 0);
    assert.ok((schedules()[0]?.next_due_at as number) > discord.now());
  });
}

test('S13.4: an age of 7 days deletes what is older and leaves newer messages and threads, and recreating is not offered', async (t) => {
  const { discord, add, later, ran } = await scheduling(t);
  const old = discord.post(3, { daysOld: 8 });
  const young = discord.post(2, { daysOld: 6 });
  discord.thread({ replies: 2, daysOld: 20 });
  const preview = await add({ 'older-than-days': 7, ...hourly });
  assert.match(preview, /older than 7 days/);
  assert.doesNotMatch(preview, /threads are deleted/i);
  await later(61 * minute);
  await ran(1);
  assert.deepEqual(old.filter((id) => ids(discord).includes(id)), []);
  assert.deepEqual(young.filter((id) => !ids(discord).includes(id)), []);
  assert.equal(discord.threads.length, 1);
  assert.equal(discord.threads[0]?.messages.length, 2);
  const registered = discord.requests.findLast((r) => r.method === 'PUT')?.body as { name: string; options?: { name: string; options?: { name: string }[] }[] }[];
  const options = registered.find((command) => command.name === 'schedule')?.options?.find((sub) => sub.name === 'add')?.options?.map((o) => o.name);
  assert.ok(options?.includes('older-than-days'));
  assert.ok(!options?.includes('method'));
});

test('S13.5: setting up needs Manage Server and the right to clear every named channel', async (t) => {
  const { discord, refused, schedules } = await scheduling(t);
  assert.match(await refused(hourly, discord.helper), /Manage Server/);
  const closed = discord.addChannel('closed', { overwrites: [{ id: discord.moderator, type: 1, allow: '0', deny: String(bits.manage) }] });
  assert.match(await refused({ channels: `<#${discord.channelId}> <#${closed.id}>`, ...hourly }), new RegExp(`Manage Messages.*<#${closed.id}>`));
  assert.equal(schedules().length, 0);
});

test('S13.5: a repeat under 1 hour and other times that say nothing are refused', async (t) => {
  const { refused, schedules } = await scheduling(t);
  assert.match(await refused({ 'every-hours': 0 }), /at least 1 hour/);
  assert.match(await refused({}), /every-hours.*weekdays/);
  assert.match(await refused({ 'every-hours': 2, weekdays: 'mon', time: '10:00' }), /every-hours.*weekdays/);
  assert.match(await refused({ weekdays: 'mon' }), /time/);
  assert.match(await refused({ weekdays: 'someday', time: '10:00' }), /weekdays/);
  assert.match(await refused({ weekdays: 'mon', time: '25:00' }), /time/);
  assert.match(await refused({ 'older-than-days': 0, ...hourly }), /older-than-days/);
  assert.equal(schedules().length, 0);
});

test('S13.5: a 26th schedule is refused', async (t) => {
  const { refused, schedules, add } = await scheduling(t);
  for (let at = 0; at < 25; at += 1) await add();
  assert.match(await refused(hourly), /25 schedules/);
  assert.equal(schedules().length, 25);
});

test('S13.6: pause removes the due time, resume counts from now, list shows both, remove stops it for good', async (t) => {
  const { discord, schedules, clears, add, list, later, ran, change } = await scheduling(t);
  await add();
  await add({ weekdays: 'mon thu', time: '09:30' });
  assert.match(await list(), /every hour.*next/is);
  await change('pause');
  assert.equal(schedules()[0]?.next_due_at, null);
  assert.ok(schedules()[1]?.next_due_at);
  assert.match(await list(), /paused[\s\S]*next|next[\s\S]*paused/i);
  await change('remove', 1);
  assert.equal(schedules().length, 1);

  discord.post(3);
  await later(5 * hour);
  await wait(100);
  assert.deepEqual([clears().length, discord.messages.length], [0, 3]);
  await change('resume');
  const due = schedules()[0]?.next_due_at as number;
  assert.ok(due > discord.now() + 55 * minute && due <= discord.now() + hour, 'counted from the resume');
  await later(61 * minute);
  await ran(1);
  assert.equal(discord.messages.length, 0);

  await change('remove');
  assert.equal(schedules().length, 0);
  discord.post(3);
  await later(day);
  await wait(100);
  assert.deepEqual([clears().length, discord.messages.length], [1, 3]);
});

test('S13.8: a run that deleted nothing and met no problem adds no log entry', async (t) => {
  const { discord, entries, add, later, ran } = await scheduling(t);
  discord.post(3, { daysOld: 1 });
  await add();
  await later(61 * minute);
  await ran(1);
  const after = entries().length;
  assert.equal(after, 1);
  await later(61 * minute);
  await ran(2);
  await wait(100);
  assert.equal(entries().length, after);
});

test('S13.9: recreating a scheduled channel makes the schedule point to the new one', async (t) => {
  const { discord, ask, text, query, add, later, ran } = await scheduling(t);
  allow(discord, bits.channels);
  const old = discord.addChannel('plans');
  await add({ channel: old.id, ...hourly });
  const { token, confirm } = await ask(discord.moderator, 'clear', { channel: old.id, method: 'recreate' });
  discord.press(discord.moderator, confirm, token);
  await until('the report', () => /^Replaced:/.test(text(token) ?? ''), 10_000);
  const made = discord.others.find((channel) => channel.name === 'plans');
  assert.ok(made && made.id !== old.id);
  assert.deepEqual(query('SELECT channel_id FROM schedule_target'), [{ channel_id: made.id as Snowflake }]);
  discord.post(3, { to: made });
  await later(61 * minute);
  await ran(1);
  assert.equal(made.messages.length, 0);
});

test('S14.5 a channel already being cleared is left out of the run and named in the log', async (t) => {
  const { discord, entries, clears, add, later, ran, confirmed } = await scheduling(t);
  await add();
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  discord.post(3, { daysOld: 1 });
  discord.intercept = async (request) => {
    if (request.path.endsWith('/bulk-delete')) await held;
    return null;
  };
  await confirmed();
  await until('the delete', () => discord.deletes().length > 0);
  await later(61 * minute);
  await until('the entry', () => entries().some((entry) => entry.kind === 'schedule'));
  assert.equal(clears().length, 0);
  assert.match(String(entries().find((entry) => entry.kind === 'schedule')?.details), new RegExp(discord.channelId));
  release();
  discord.intercept = () => null;
  await ran(0);
});

test('a schedule stays paused after the bot is removed and added back, until an admin resumes it', async (t) => {
  const { discord, add, list, later, change, clears, ran } = await scheduling(t);
  await add();
  discord.removeBot(discord.guildId);
  await wait(100);
  discord.post(3, { daysOld: 1 });
  discord.invite(discord.guildId);
  await wait(200);
  await later(3 * hour);
  await wait(100);
  assert.equal(clears().length, 0);
  assert.match(await list(), /removed from the server/);
  await change('resume', 0);
  await later(2 * hour);
  await ran(1);
});

test('a list too long for one message names the channels in its file', async (t) => {
  const { discord, add, ask } = await scheduling(t);
  const channels = Array.from({ length: 10 }, (_, at) => discord.addChannel(`room-${at}`).id);
  for (let at = 0; at < 9; at += 1) await add({ channels: channels.map((id) => `<#${id}>`).join(' '), 'every-hours': 1 });
  const { token } = await ask(discord.moderator, 'schedule list');
  const file = discord.replies.get(token)?.[0]?.file;
  assert.match(file?.text ?? '', /#room-9/);
  assert.doesNotMatch(file?.text ?? '', /<#|<t:/);
});

const category = { type: 4 };
/** The text of each log entry of schedules, with its details. */
const logged = (entries: () => Record<string, unknown>[]) => entries().filter((entry) => entry.kind === 'schedule').map((entry) => `${entry.summary} ${entry.details}`);

test('S14.3 schedules of a server the bot was removed from stay paused when clearing is switched off and on', async (t) => {
  const { discord, schedules, add, clearing, later, change } = await scheduling(t);
  await add();
  discord.removeBot(discord.guildId);
  discord.invite(discord.guildId);
  await later(minute);
  await clearing(false);
  await clearing(true);
  assert.equal(schedules()[0]?.next_due_at, null);
  await change('resume');
  assert.notEqual(schedules()[0]?.next_due_at, null);
});

test('S14.1 a schedule on a category warns, clears a channel added later at the next run, and names it as new that time only', async (t) => {
  const { discord, entries, add, later, ran } = await scheduling(t);
  const games = discord.addChannel('games', category);
  const chess = discord.addChannel('chess', { parentId: games.id });
  discord.post(3, { daysOld: 1, to: chess });
  const preview = await add({ ...hourly, channel: games.id });
  assert.match(preview, /also covers channels added to it later/i);
  assert.match(preview, new RegExp(`<#${games.id}>`));
  await later(61 * minute);
  await ran(1);
  assert.equal(chess.messages.length, 0);
  assert.deepEqual(logged(entries).filter((entry) => /first time/.test(entry)), []);

  const poker = discord.addChannel('poker', { parentId: games.id });
  discord.post(3, { daysOld: 1, to: poker });
  await later(61 * minute);
  await ran(2);
  assert.equal(poker.messages.length, 0);
  const named = logged(entries).filter((entry) => /first time/.test(entry));
  assert.equal(named.length, 1);
  assert.match(named[0] ?? '', new RegExp(poker.id));
  assert.doesNotMatch(named[0] ?? '', new RegExp(chess.id));

  await later(61 * minute);
  await ran(3);
  assert.equal(logged(entries).filter((entry) => /first time/.test(entry)).length, 1);
});

test('S14.1 a category needs the right to clear in every channel that is in it', async (t) => {
  const { discord, refused } = await scheduling(t);
  const games = discord.addChannel('games', category);
  const secret = discord.addChannel('secret', { parentId: games.id, overwrites: [{ id: discord.moderatorRole, type: 0, allow: '0', deny: String(bits.manage) }] });
  assert.match(await refused({ ...hourly, channel: games.id }), new RegExp(`Manage Messages.*<#${secret.id}>`));
});

test('S14.2 turning clearing on again resumes every schedule but the one an admin had paused', async (t) => {
  const { discord, schedules, add, change, clearing } = await scheduling(t);
  const other = discord.addChannel('other');
  await add();
  await add({ ...hourly, channel: other.id });
  await change('pause', 0);
  await clearing(false);
  assert.deepEqual(schedules().map((row) => row.next_due_at), [null, null]);
  await clearing(true);
  const [paused, resumed] = schedules();
  assert.equal(paused?.next_due_at, null);
  assert.notEqual(resumed?.next_due_at, null);
});

test('S14.4 a due schedule of a server that is out of reach keeps its due time and runs afterwards', async (t) => {
  const { discord, schedules, clears, add, ran, list } = await scheduling(t);
  await add();
  const due = schedules()[0]?.next_due_at;
  discord.post(3, { daysOld: 1 });
  discord.beginOutage(discord.guildId);
  discord.advance(61 * minute);
  await wait(1500);
  assert.equal(schedules()[0]?.next_due_at, due);
  assert.equal(clears().length, 0);
  discord.endOutage(discord.guildId);
  await list();
  await ran(1);
  assert.equal(discord.messages.length, 0);
});
