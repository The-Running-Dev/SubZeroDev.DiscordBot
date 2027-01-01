import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { Snowflake } from '../core/index.ts';
import { begin, until } from '../testing/bot.ts';
import { browser, type Running } from '../testing/browser.ts';
import type { Seen } from '../testing/discord.ts';
import { type Element, openPage } from '../testing/page.ts';

const quick = { saving: 20, firstRetry: 10, longestRetry: 50, privateProgress: 0, publicProgress: 0 };
const serverB = '9100000000000001' as Snowflake;
const manageChannels = 1n << 4n;

const isDeletion = (r: Seen): boolean => r.path.endsWith('/bulk-delete') || (r.method === 'DELETE' && r.path.includes('/messages/'));
const running = (t: TestContext) => begin(t, quick);

/** Recreating needs the bot to hold Manage Channels. */
function allowChannels({ discord }: Running): void {
  discord.rolePermissions.set(discord.moderatorRole, (discord.rolePermissions.get(discord.moderatorRole) ?? 0n) | manageChannels);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
}

const query = (folder: { path: string }, text: string): Record<string, unknown>[] => {
  const db = new DatabaseSync(join(folder.path, 'bot.sqlite'));
  try {
    return db.prepare(text).all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
};
const saved = (bot: Running) => query(bot.folder, 'SELECT confirmation, source, method FROM clear ORDER BY id');

/** A person signed in to the dashboard, asking it what the page asks. */
async function signedIn(bot: Running, userId: Snowflake = bot.discord.moderator, guildIds: Snowflake[] = [bot.discord.guildId]) {
  const person = browser(bot);
  await person.signIn(userId, guildIds);
  const post = (path: string, body?: unknown, guild: Snowflake = bot.discord.guildId) =>
    person.open(`/api/servers/${guild}/clears${path}`, { method: 'POST', headers: { origin: 'http://localhost:8080', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body }) });
  const preview = (targets: Snowflake[], { method = 'inPlace', filter = { keepPinned: false }, guild = bot.discord.guildId }: { method?: string; filter?: object; guild?: Snowflake } = {}) =>
    post('/preview', { targets, method, filter, withCount: true }, guild);
  const go = (previewId: string, guild?: Snowflake) => post('', { previewId, confirmation: 'confirmed' }, guild);
  return { ...person, post, preview, go };
}

/** The dashboard's page of the server, with a channel ticked. */
async function onPage(t: TestContext, bot: Running, ...channels: Snowflake[]) {
  const person = await signedIn(bot);
  const page = await openPage(t, person, `#/servers/${bot.discord.guildId}`);
  for (const id of channels.length === 0 ? [bot.discord.channelId] : channels) page.one((one) => one.attributes.get('value') === id).checked = true;
  const dialog = page.one((one) => one.tag === 'dialog');
  return { person, page, dialog, press: (shift = false) => page.button('Clear').click({ shift }) };
}

const shows = (page: Element, pattern: RegExp) => until(`the page to show ${pattern}`, () => pattern.test(page.text), 20_000);

test('S12.1 pressing Clear shows the channels, method, warnings and rough count, and deletes nothing until confirmed', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  discord.post(3, { daysOld: 1 });
  const { page, dialog, press } = await onPage(t, bot);
  await press();
  assert.equal(dialog.open, true);
  assert.match(dialog.text, /# .+: about 3 messages/);
  assert.match(dialog.text, /Method: delete the messages\. Every message, pinned ones included\./);
  await wait(200);
  assert.deepEqual(discord.deletes(), []);
  assert.deepEqual(saved(bot), []);

  await dialog.button('No, keep everything').click();
  assert.equal(dialog.open, false);
  await wait(200);
  assert.deepEqual(saved(bot), []);

  await press();
  await dialog.button('Yes, clear').click();
  await shows(page, /Finished · delete/);
  assert.match(page.text, /done, 3 messages deleted/);
  assert.deepEqual(saved(bot), [{ confirmation: 'confirmed', source: 'dashboard', method: 'inPlace' }]);
});

test('S12.1 the dialog for replacing a channel carries its warnings', async (t) => {
  const bot = await running(t);
  allowChannels(bot);
  bot.discord.post(2, { daysOld: 1 });
  const { page, dialog, press } = await onPage(t, bot);
  page.named('method').value = 'recreate';
  await press();
  assert.match(dialog.text, /Method: replace/);
  assert.match(dialog.text, /new ID/);
  assert.match(dialog.text, /Webhooks and invites/);
  assert.deepEqual(saved(bot), []);
});

test('S12.2 holding Shift starts clearing in place with no dialog, recorded as skipped', async (t) => {
  const bot = await running(t);
  bot.discord.post(3, { daysOld: 1 });
  const { page, dialog, press } = await onPage(t, bot);
  await press(true);
  assert.equal(dialog.shown, 0);
  await shows(page, /Finished · delete .+ · confirmation skipped/);
  assert.deepEqual(saved(bot), [{ confirmation: 'skipped', source: 'dashboard', method: 'inPlace' }]);
  assert.equal(bot.discord.messages.length, 0);
});

test('S12.2 holding Shift starts replacing a channel with no dialog, recorded as skipped', async (t) => {
  const bot = await running(t);
  allowChannels(bot);
  const other = bot.discord.addChannel('old');
  bot.discord.post(2, { to: other, daysOld: 1 });
  await wait(200);
  const { page, dialog, press } = await onPage(t, bot, other.id);
  page.named('method').value = 'recreate';
  await press(true);
  assert.equal(dialog.shown, 0);
  await shows(page, /Finished · replace .+ · confirmation skipped/);
  assert.match(page.text, /done, replaced/);
  assert.deepEqual(saved(bot), [{ confirmation: 'skipped', source: 'dashboard', method: 'recreate' }]);
});

/** Lets `free` deletions through and keeps the next one waiting until released. */
function holdingAfter({ discord }: Running, free: number): () => void {
  let seen = 0;
  let open = false;
  discord.intercept = async (r) => {
    if (!isDeletion(r)) return null;
    const mine = ++seen;
    while (mine > free && !open) await wait(5);
    return null;
  };
  return () => { open = true; };
}

test('S12.3 the count rises on the page without it being loaded again', async (t) => {
  const bot = await running(t);
  bot.discord.post(250, { daysOld: 1 });
  const release = holdingAfter(bot, 1);
  const { page, press } = await onPage(t, bot);
  await press(true);
  await shows(page, /in work, 100 messages deleted/);
  release();
  await shows(page, /done, 250 messages deleted/);
});

test('S12.3 Cancel on the page stops the clear', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  discord.post(250, { daysOld: 1 });
  const release = holdingAfter(bot, 1);
  const { page, press } = await onPage(t, bot);
  await press(true);
  await shows(page, /in work, 100 messages deleted/);
  const cancelled = page.button('Cancel').click();
  await until('the cancellation to be saved', () => query(bot.folder, 'SELECT cancel_requested_at AS at FROM clear')[0]?.at != null);
  release();
  await cancelled;
  await shows(page, /^Cancelled · /m);
  await wait(200);
  // The one request that was already under way may still have happened.
  assert.ok(discord.messages.length >= 50, `${discord.messages.length} messages are left`);
  assert.equal(discord.deletes().length <= 2, true);
});

test('S12.4 the dashboard and /clear allow and refuse the same people and channels', async (t) => {
  const bot = await running(t);
  const { discord, ask } = bot;
  // The bot may not delete in here.
  const shut = discord.addChannel('shut', { overwrites: [{ id: discord.botId, type: 1, allow: '0', deny: String(1n << 13n) }] });
  // The helper may not see this one.
  const hidden = discord.addChannel('hidden', { overwrites: [{ id: discord.helper, type: 1, allow: '0', deny: String(1n << 10n) }] });
  await wait(200);
  discord.post(2, { daysOld: 1 });
  discord.post(2, { to: shut, daysOld: 1 });
  discord.post(2, { to: hidden, daysOld: 1 });
  const cases: [Snowflake, Snowflake, boolean][] = [
    [discord.moderator, discord.channelId, true], [discord.member, discord.channelId, false], [discord.helper, discord.channelId, true],
    [discord.moderator, shut.id, false], [discord.helper, hidden.id, false], [discord.moderator, hidden.id, true],
  ];
  for (const [user, channel, allowed] of cases) {
    // The bot sends Discord at most 50 requests a second, and a sign-in that meets that limit is not sent again.
    await wait(1000);
    const command = await ask(user, 'clear', { channel });
    const dashboard = await (await signedIn(bot, user)).preview([channel]);
    assert.equal(command.confirm !== '', allowed, `/clear for ${user} in ${channel}: ${command.reply.text}`);
    assert.equal(dashboard.status === 200, allowed, `the dashboard for ${user} in ${channel}: ${dashboard.text}`);
  }
});

test('S12.4 replacing, the switch and a right lost before confirming count the same on the dashboard', async (t) => {
  const bot = await running(t);
  const { discord, ask } = bot;
  discord.post(2, { daysOld: 1 });
  const moderator = await signedIn(bot);

  // Nobody holds Manage Channels yet.
  assert.equal((await ask(discord.moderator, 'clear', { method: 'recreate' })).confirm, '');
  assert.equal((await moderator.preview([discord.channelId], { method: 'recreate' })).json().code, 'actorMissing');
  allowChannels(bot);
  await wait(200);
  assert.notEqual((await ask(discord.moderator, 'clear', { method: 'recreate' })).confirm, '');
  assert.equal((await moderator.preview([discord.channelId], { method: 'recreate' })).status, 200);

  const command = await ask(discord.moderator);
  const preview = (await moderator.preview([discord.channelId])).json() as { id: string };
  const rights = discord.memberRoles.get(discord.moderator) ?? [];
  discord.memberRoles.set(discord.moderator, []);
  const confirmed = discord.press(discord.moderator, command.confirm, command.token);
  await until('the answer to the button', () => /need/i.test(discord.replies.get(confirmed)?.at(-1)?.text ?? ''));
  assert.equal((await moderator.go(preview.id)).status, 403);
  assert.deepEqual(saved(bot), []);
  discord.memberRoles.set(discord.moderator, rights);

  discord.memberRoles.set('700' as Snowflake, []);
  await ask('700' as Snowflake, 'feature', { feature: 'clearing', state: 'off' });
  assert.match((await ask(discord.moderator)).reply.text, /Clearing is turned off/);
  assert.equal((await moderator.preview([discord.channelId])).json().code, 'featureOff');
});

test('S12.5 an ID from one server is not found on another, also for someone in both', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  discord.invite(serverB);
  discord.addChannel('b', { guildId: serverB });
  await wait(200);
  discord.post(2, { daysOld: 1 });
  const person = await signedIn(bot, discord.moderator, [discord.guildId, serverB]);

  const preview = (await person.preview([discord.channelId])).json() as { id: string };
  assert.equal((await person.go(preview.id, serverB)).status, 404);
  assert.deepEqual(saved(bot), []);

  const release = holdingAfter(bot, 0);
  const started = await person.go(preview.id);
  assert.equal(started.status, 201, started.text);
  const { id } = started.json() as { id: string };
  assert.equal((await person.open(`/api/servers/${serverB}/clears/${id}`)).status, 404);
  assert.equal((await person.post(`/${id}/cancel`, undefined, serverB)).status, 404);
  assert.deepEqual((await person.open(`/api/servers/${serverB}/clears`)).json().items, []);
  // On its own server the same ID is found.
  assert.equal((await person.open(`/api/servers/${discord.guildId}/clears/${id}`)).status, 200);
  assert.equal(query(bot.folder, 'SELECT cancel_requested_at AS at FROM clear')[0]?.at, null);
  release();
});

test('S12 a request that is not a clear request is refused, and nothing is deleted', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  discord.post(2, { daysOld: 1 });
  const person = await signedIn(bot);
  const targets = [discord.channelId];
  const filter = { keepPinned: false };
  // A misspelled or mistyped filter must not be dropped: that would delete more than was asked for.
  for (const body of [
    null, {}, { targets: [], method: 'inPlace', filter, withCount: true }, { targets: ['x'], method: 'inPlace', filter, withCount: true },
    { targets, method: 'other', filter, withCount: true }, { targets, method: 'inPlace', filter: {}, withCount: true },
    { targets, method: 'inPlace', filter: { keepPinned: false, lastn: 1 }, withCount: true }, { targets, method: 'inPlace', filter: { keepPinned: false, lastN: '1' }, withCount: true },
    { targets, method: 'inPlace', filter: { keepPinned: false, before: 'yesterday' }, withCount: true },
  ]) {
    const answer = await person.post('/preview', body);
    assert.equal(answer.status, 400, `${JSON.stringify(body)}: ${answer.text}`);
  }
  assert.equal((await person.post('', { previewId: 'x', confirmation: 'sure' })).status, 400);
  assert.equal((await person.open(`/api/servers/${discord.guildId}/clears/preview`, { method: 'POST', body: {} })).status, 403);
  assert.deepEqual(saved(bot), []);
});

test('S12.1 the dialog says that threads go too, with what others wrote in them', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  discord.thread({ replies: 3, daysOld: 1, by: { id: discord.helper } });
  discord.post(2, { daysOld: 1 });
  const { page, dialog, press } = await onPage(t, bot);
  await press();
  assert.match(dialog.text, /Messages in threads are not counted\./);
  assert.match(dialog.text, /Threads are deleted too, with all that is in them, also what other people wrote\. One with something posted after you confirm stays, with only that\./);
  await dialog.button('No, keep everything').click();

  // A filtered clear leaves them.
  page.named('from').value = 'people';
  await press();
  assert.match(dialog.text, /Threads and what is in them stay\./);
  assert.doesNotMatch(dialog.text, /Threads are deleted/);
});

test('S12.1 the dialog says that threads stay for somebody without Manage Threads', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  discord.post(2, { daysOld: 1 });
  const person = await signedIn(bot, discord.helper);
  const page = await openPage(t, person, `#/servers/${discord.guildId}`);
  page.one((one) => one.attributes.get('value') === discord.channelId).checked = true;
  await page.button('Clear').click();
  const dialog = page.one((one) => one.tag === 'dialog');
  assert.match(dialog.text, /Threads stay as they are, because you do not have Manage Threads\./);
  assert.doesNotMatch(dialog.text, /Threads are deleted/);
});

test('S12.1 the dialog for a forum says that whole posts go, with the replies of others', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  discord.channelType = 15;
  discord.dispatch('CHANNEL_UPDATE', { id: discord.channelId, guild_id: discord.guildId, type: 15, name: 'general', position: 0, permission_overwrites: [] });
  discord.thread({ replies: 7, daysOld: 1 });
  await wait(200);
  const { page, dialog, press } = await onPage(t, bot);
  const whole = /In a forum, whole posts are chosen, by who started each and when\. Each is deleted with all its replies, also those by other people\./;

  page.named('lastN').value = '1';
  await press();
  assert.match(dialog.text, /The newest 1 post, pinned ones included\./);
  assert.match(dialog.text, whole);
  assert.doesNotMatch(dialog.text, /Threads|1 message/);
  await dialog.button('No, keep everything').click();

  page.named('lastN').value = '';
  page.named('from').value = 'one';
  page.named('person').value = discord.member;
  page.named('keepPinned').checked = true;
  await press();
  assert.match(dialog.text, new RegExp(`Every post started by the person ${discord.member}, except pinned ones\\.`));
  assert.match(dialog.text, whole);
  assert.match(dialog.text, /Pinned posts stay as they are\./);
  await dialog.button('No, keep everything').click();

  page.named('from').value = 'bots';
  page.named('person').value = '';
  await press();
  assert.match(dialog.text, /A post whose first message is gone stays too, because I cannot tell who started it\./);
});

test('S12.1 the dialog for replacing says that what is posted until the old channel is gone is deleted too', async (t) => {
  const bot = await running(t);
  allowChannels(bot);
  bot.discord.post(2, { daysOld: 1 });
  const { page, dialog, press } = await onPage(t, bot);
  page.named('method').value = 'recreate';
  await press();
  assert.match(dialog.text, /Also deleted is what is posted before the old channel is gone\./);
  assert.match(dialog.text, /Messages in threads are not counted\./);
});

test('S12 a person\'s ID under another choice in From is refused, not dropped', async (t) => {
  const bot = await running(t);
  bot.discord.post(2, { daysOld: 1 });
  const { page, press } = await onPage(t, bot);
  page.named('person').value = bot.discord.member;
  await press(true);
  assert.match(page.text, /choose "One person" under From, or empty the ID/);
  await wait(200);
  assert.deepEqual(saved(bot), []);
  assert.deepEqual(bot.discord.deletes(), []);
});

/** Makes the page's next request that `wanted` picks fail as a lost connection does. */
function losing(wanted: (path: string, method: string) => boolean): void {
  const page = globalThis.fetch;
  let lost = false;
  globalThis.fetch = (input, options) => {
    if (!lost && wanted(String(input), options?.method ?? 'GET')) {
      lost = true;
      return Promise.reject(new TypeError('fetch failed'));
    }
    return page(input, options);
  };
}

test('S12.3 a lost look at the list does not stop the page from looking again', async (t) => {
  const bot = await running(t);
  bot.discord.post(250, { daysOld: 1 });
  const release = holdingAfter(bot, 1);
  const { page, press } = await onPage(t, bot);
  await press(true);
  await shows(page, /in work, 100 messages deleted/);
  losing((path, method) => method === 'GET' && /\/clears$/.test(path));
  await shows(page, /The list could not be read\. Trying again\./);
  release();
  await shows(page, /done, 250 messages deleted/);
  assert.doesNotMatch(page.text, /could not be read/);
});

test('S12 a lost answer to Clear or Yes is said on the page', async (t) => {
  const bot = await running(t);
  bot.discord.post(2, { daysOld: 1 });
  const { page, dialog, press } = await onPage(t, bot);
  losing((path) => path.endsWith('/preview'));
  await press();
  assert.match(page.text, /No answer came back\. Nothing was started\./);
  await press();
  losing((path, method) => method === 'POST' && path.endsWith('/clears'));
  await dialog.button('Yes, clear').click();
  assert.match(page.text, /No answer came back\. Look in the list below to see whether the clear started\./);
});

test('S12.3 Cancel can be pressed again after it is refused or lost', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  discord.post(250, { daysOld: 1 });
  const release = holdingAfter(bot, 1);
  const { page, press } = await onPage(t, bot);
  await press(true);
  await shows(page, /in work, 100 messages deleted/);
  const cancel = page.button('Cancel');

  losing((path) => path.endsWith('/cancel'));
  await cancel.click();
  assert.match(page.text, /No answer came back\. The clear may still be running\./);
  assert.equal(page.button('Cancel').disabled, false);

  const network = globalThis.fetch;
  globalThis.fetch = (input, options) => (String(input).endsWith('/cancel')
    ? Promise.resolve(new Response(JSON.stringify({ message: 'You may not cancel this.' }), { status: 403 }))
    : network(input, options));
  await page.button('Cancel').click();
  assert.match(page.text, /You may not cancel this\./);
  assert.equal(page.button('Cancel').disabled, false);
  release();
});

test('S12 pressing "Show older" twice asks once', async (t) => {
  const bot = await running(t);
  const { page } = await onPage(t, bot);
  const network = globalThis.fetch;
  let asked = 0;
  globalThis.fetch = (input, options) => {
    if (!String(input).includes('?after=')) return network(input, options);
    asked += 1;
    return Promise.resolve(new Response(JSON.stringify({ items: [], next: null })));
  };
  const older = page.one((one) => one.tag === 'button' && one.children.join('') === 'Show older');
  await Promise.all([older.click(), older.click()]);
  assert.equal(asked, 1);
});

test('S12 a channel that can no longer be cleared at the start is named', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const shut = discord.addChannel('shut');
  await wait(200);
  discord.post(2, { daysOld: 1 });
  discord.post(2, { to: shut, daysOld: 1 });
  const { page, dialog, press } = await onPage(t, bot, discord.channelId, shut.id);
  await press();
  shut.overwrites = [{ id: discord.botId, type: 1, allow: '0', deny: String(1n << 13n) }];
  discord.dispatch('CHANNEL_UPDATE', discord.otherChannel(shut));
  await wait(200);
  await dialog.button('Yes, clear').click();
  assert.match(page.text, /Started\. Left alone, because that is no longer possible there: # shut\./);
});

test('S12 a replacement that could not be named says what to rename it to', async (t) => {
  const bot = await running(t);
  allowChannels(bot);
  bot.discord.post(2, { daysOld: 1 });
  bot.discord.intercept = (r) => (r.method === 'PATCH' && /^\/channels\/\d+$/.test(r.path) ? { status: 403, body: { code: 50013 } } : null);
  const { page, press } = await onPage(t, bot);
  page.named('method').value = 'recreate';
  await press(true);
  await shows(page, /failed, replaced\./);
  assert.match(page.text, /The new channel could not be given its name and place\. Please rename the new channel to general\./);
});

test('S12 a channel that was not replaced is not said to be still to come', async (t) => {
  const bot = await running(t);
  allowChannels(bot);
  bot.discord.post(2, { daysOld: 1 });
  bot.discord.intercept = (r) => (r.method === 'POST' && /^\/guilds\/\d+\/channels$/.test(r.path) ? { status: 400, body: { code: 50035 } } : null);
  const { page, press } = await onPage(t, bot);
  page.named('method').value = 'recreate';
  await press(true);
  await shows(page, /failed, not replaced\./);
  assert.doesNotMatch(page.text, /not replaced yet|rename/);
});
