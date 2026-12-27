import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import type { Snowflake } from '../core/index.ts';
import { begin, until } from '../testing/bot.ts';
import { browser, type Running } from '../testing/browser.ts';
import { type Element, openPage } from '../testing/page.ts';

const manage = 1n << 13n;
const manageServer = 1n << 5n;
const view = 1n << 10n;

/** The bot, with a moderator who also has Manage Server. */
async function running(t: TestContext) {
  const bot = await begin(t, { saving: 20, firstRetry: 10, longestRetry: 50, privateProgress: 0, publicProgress: 0 });
  const { discord } = bot;
  discord.rolePermissions.set(discord.moderatorRole, (discord.rolePermissions.get(discord.moderatorRole) ?? 0n) | manageServer);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
  return bot;
}

function stored(bot: Running): Record<string, unknown>[] {
  const db = new DatabaseSync(join(bot.folder.path, 'bot.sqlite'));
  try {
    return db.prepare('SELECT s.repeat, s.max_age_ms, s.keep_pinned, s.held_by_admin, t.channel_id FROM schedule s JOIN schedule_target t ON t.schedule_id = s.id ORDER BY s.id, t.rowid')
      .all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

const hourly = (...targets: string[]) => ({ targets, what: { kind: 'wipe' }, keepPinned: false, repeat: { kind: 'everyHours', hours: 1 } });

async function signedIn(bot: Running, userId: Snowflake = bot.discord.moderator) {
  const person = browser(bot);
  await person.signIn(userId, [bot.discord.guildId]);
  const send = async (method: string, path = '', body?: unknown) => {
    const answer = await person.open(`/api/servers/${bot.discord.guildId}/schedules${path}`,
      { method, headers: { origin: 'http://localhost:8080', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body }) });
    return { status: answer.status, body: JSON.parse(answer.text) };
  };
  return { ...person, send };
}

test('S14.6 a schedule is added, changed, paused, resumed and removed on the dashboard', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const other = discord.addChannel('other');
  const { send } = await signedIn(bot);

  const preview = await send('POST', '/preview', hourly(discord.channelId));
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.body.channels.map((one: { id: string }) => one.id), [discord.channelId]);
  assert.deepEqual(preview.body.warnings, ['threadsDeleted', 'pinsLost']);

  assert.equal((await send('POST', '', hourly(discord.channelId))).status, 400);
  assert.deepEqual(stored(bot), []);

  const made = await send('POST', '', { ...hourly(discord.channelId), confirmed: true });
  assert.equal(made.status, 201);
  const listed = await send('GET');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.map((one: { id: string }) => one.id), [made.body.id]);

  const next = { targets: [other.id], what: { kind: 'olderThan', ageMs: 7 * 86_400_000 }, keepPinned: true, repeat: { kind: 'weekly', days: [1, 4], time: '04:30' } };
  assert.equal((await send('PUT', `/${made.body.id}`, next)).status, 400);
  const changed = await send('PUT', `/${made.body.id}`, { ...next, confirmed: true });
  assert.equal(changed.status, 200);
  assert.deepEqual(changed.body.repeat, next.repeat);
  assert.deepEqual(stored(bot), [{ repeat: JSON.stringify(next.repeat), max_age_ms: 7 * 86_400_000, keep_pinned: 1, held_by_admin: 0, channel_id: other.id }]);

  const paused = await send('POST', `/${made.body.id}/pause`);
  assert.equal(paused.status, 200);
  assert.deepEqual(paused.body.holds, ['byAdmin']);
  const resumed = await send('POST', `/${made.body.id}/resume`);
  assert.deepEqual([resumed.status, resumed.body.holds], [200, []]);

  assert.equal((await send('DELETE', `/${made.body.id}`)).status, 200);
  assert.deepEqual(stored(bot), []);
  assert.equal((await send('DELETE', `/${made.body.id}`)).status, 404);
});

test('S14.6 the dashboard refuses what the command refuses', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const secret = discord.addChannel('secret', { overwrites: [{ id: discord.moderatorRole, type: 0, allow: '0', deny: String(manage) }] });
  const { send } = await signedIn(bot);

  for (const path of ['/preview', '']) {
    const refused = await send('POST', path, { ...hourly(secret.id), ...(path === '' ? { confirmed: true } : {}) });
    assert.equal(refused.status, 403);
    assert.match(refused.body.message, /Manage Messages/);
  }
  assert.equal((await send('POST', '', { ...hourly(), confirmed: true })).status, 400);
  assert.equal((await send('POST', '', { ...hourly(discord.channelId), repeat: { kind: 'everyHours', hours: 0 }, confirmed: true })).status, 400);
  assert.equal((await send('POST', '', { ...hourly(discord.channelId), extra: 1, confirmed: true })).status, 400);
  assert.deepEqual(stored(bot), []);

  const other = await signedIn(bot, discord.member);
  assert.equal((await other.send('GET')).status, 403);
  assert.equal((await other.send('POST', '', { ...hourly(discord.channelId), confirmed: true })).status, 403);
  assert.deepEqual(stored(bot), []);
});

/** The dashboard's part that holds the schedules. */
async function onPage(t: TestContext, bot: Running) {
  const person = await signedIn(bot);
  const page = await openPage(t, person, `#/servers/${bot.discord.guildId}`);
  const section = (): Element => page.one((one) => one.attributes.get('id') === 'schedules');
  const tick = (value: string) => {
    section().one((one) => one.attributes.get('value') === value).checked = true;
  };
  const dialog = () => section().one((one) => one.tag === 'dialog');
  return { section, tick, dialog };
}

const shows = (part: () => Element, pattern: RegExp) => until(`the page to show ${pattern}`, () => pattern.test(part().text), 20_000);

test('S14.6 the page asks before it saves a schedule, and then lists it with what can be done to it', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const { section, tick, dialog } = await onPage(t, bot);
  tick(discord.channelId);
  section().named('hours').value = '2';

  await section().button('Add schedule').click();
  assert.equal(dialog().open, true);
  assert.match(dialog().text, /every 2 hours/);
  assert.match(dialog().text, /cannot be brought back/);
  await dialog().button('No, save nothing').click();
  assert.deepEqual(stored(bot), []);

  await section().button('Add schedule').click();
  await dialog().button('Yes, save').click();
  await shows(section, /everything, every 2 hours/);
  assert.equal(stored(bot).length, 1);

  await section().button('Pause').click();
  await shows(section, /paused/);
  await section().button('Resume').click();
  await shows(section, /next \d{4}-/);

  await section().button('Change').click();
  assert.equal(section().named('hours').value, '2');
  section().named('hours').value = '5';
  await section().button('Save changes').click();
  await dialog().button('Yes, save').click();
  await shows(section, /every 5 hours/);
  assert.equal(stored(bot).length, 1);

  await section().button('Remove').click();
  await shows(section, /no repeating clears/i);
  assert.deepEqual(stored(bot), []);
});

test('S14.6 a refusal never names a channel the person cannot see', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const projects = discord.addChannel('projects', { type: 4 });
  const secret = discord.addChannel('layoffs', { parentId: projects.id, overwrites: [{ id: discord.moderatorRole, type: 0, allow: '0', deny: String(view) }] });
  const { send } = await signedIn(bot);

  for (const target of [projects.id, secret.id]) {
    const refused = await send('POST', '/preview', hourly(target));
    assert.equal(refused.status, 403);
    assert.match(refused.body.message, /Manage Messages/);
    assert.doesNotMatch(refused.body.message, /layoffs/);
  }
});

test('S14.6 a schedule picked to change while another is being saved is left alone', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const other = discord.addChannel('other');
  const { send } = await signedIn(bot);
  for (const channel of [discord.channelId, other.id]) assert.equal((await send('POST', '', { ...hourly(channel), confirmed: true })).status, 201);
  const before = stored(bot);

  const page = await openPage(t, await signedIn(bot), `#/servers/${discord.guildId}`);
  const section = page.one((one) => one.attributes.get('id') === 'schedules');
  const dialog = section.one((one) => one.tag === 'dialog');
  const change = (at: number) => section.all((one) => one.tag === 'button' && one.text === 'Change')[at]!.click();
  await change(0);
  const saving = section.button('Save changes').click();
  await change(1);
  await saving;

  assert.equal(dialog.open ?? false, false);
  assert.deepEqual(stored(bot), before);
});
