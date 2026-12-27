import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { Pace } from '../clearing/index.ts';
import { begin, program, until } from '../testing/bot.ts';
import type { FakeChannel, FakeDiscord, GivenOptions, Seen } from '../testing/discord.ts';

const quick = { saving: 20, firstRetry: 10, longestRetry: 50, privateProgress: 0, publicProgress: 0 };
const manage = String(1n << 13n);
const lines = (text: string | undefined, start = '- '): string[] => (text ?? '').split('\n').filter((line) => line.startsWith(start));
const named = (channels: { id: string }[]): string => channels.map((c) => `<#${c.id}>`).join(' ');
const left = (channels: FakeChannel[]): number[] => channels.map((c) => c.messages.length);

/** Channels c0, c1 and so on in a category, with some messages each. */
function category(discord: FakeDiscord, count: number, messages = 0, name = 'c') {
  const parent = discord.addChannel(`${name} group`, { type: 4 });
  const channels = Array.from({ length: count }, (_, i) => discord.addChannel(`${name}${i}`, { parentId: parent.id, position: i }));
  for (const channel of channels) if (messages > 0) discord.post(messages, { to: channel, daysOld: 1 });
  return { parent, channels };
}

/** Holds back every deletion until its channel is let go. */
function gate(discord: FakeDiscord) {
  const open = new Set<string>();
  const started: string[] = [];
  let all = false;
  const channelOf = (r: Seen) => r.path.split('/')[2] ?? '';
  discord.intercept = async (r) => {
    if (!r.path.endsWith('/bulk-delete') && !(r.method === 'DELETE' && r.path.includes('/messages/'))) return null;
    const id = channelOf(r);
    if (!started.includes(id)) started.push(id);
    for (const end = performance.now() + 10_000; !all && !open.has(id) && performance.now() < end; ) await wait(5);
    return null;
  };
  return { started, letGo: (id: string) => void open.add(id), letAllGo: () => { all = true; } };
}

const rows = (folder: { path: string }, query: string): Record<string, unknown>[] => {
  const db = new DatabaseSync(join(folder.path, 'bot.sqlite'), { readOnly: true });
  try {
    return db.prepare(query).all();
  } finally {
    db.close();
  }
};

async function several(t: TestContext, pace: Partial<Pace> = {}) {
  const bot = await begin(t, { ...quick, ...pace });
  const warnings: string[] = [];
  const listen = (warning: Error) => void warnings.push(warning.name);
  process.on('warning', listen);
  t.after(() => {
    process.off('warning', listen);
    assert.deepEqual(warnings.filter((name) => name === 'MaxListenersExceededWarning'), []);
  });
  return { ...bot, listed: async () => (await bot.ask(bot.discord.moderator, 'clears')).reply };
}

test('S7.1: a category lists what can be cleared and why the rest cannot, and exactly the listed channels are cleared', async (t) => {
  const { discord, ask, report } = await several(t);
  const { parent, channels: [plain, news] } = category(discord, 2, 3);
  assert.ok(plain && news);
  news.type = 5;
  discord.dispatch('CHANNEL_UPDATE', discord.otherChannel(news));
  const voice = discord.addChannel('talk', { type: 2, parentId: parent.id, position: 0 });
  const forum = discord.addChannel('help', { type: 15, parentId: parent.id, position: 3 });
  const stage = discord.addChannel('stage', { type: 13, parentId: parent.id, position: 6 });
  const noBot = discord.addChannel('no-bot', { parentId: parent.id, position: 5, overwrites: [{ id: discord.botId, type: 1, allow: '0', deny: manage }] });
  const noPerson = discord.addChannel('no-person', { parentId: parent.id, position: 4, overwrites: [{ id: discord.moderator, type: 1, allow: '0', deny: manage }] });
  const outside = discord.addChannel('outside');
  for (const to of [voice, stage, noBot, noPerson, outside]) discord.post(2, { to });
  discord.post(2);
  discord.thread({ parentId: forum.id, replies: 1, daysOld: 1 });
  discord.thread({ parentId: plain.id, replies: 1, daysOld: 1 });

  const { reply, token, confirm } = await ask(discord.moderator, 'clear', { channel: parent.id });
  // As Discord shows them: by position, with the voice channel last.
  assert.deepEqual(lines(reply.text), [
    `- <#${plain.id}>: 3 messages`, `- <#${news.id}>: 3 messages`, `- <#${forum.id}>: 1 post`, `- <#${voice.id}>: 2 messages`,
    `- <#${noPerson.id}>: you need **Manage Messages**, **View Channel**, **Read Message History** there`,
    `- <#${noBot.id}>: I need **Manage Messages** there`, `- <#${stage.id}>: I cannot clear this kind of channel`,
  ]);
  assert.match(reply.text, /^Delete every message in each of these 4 channels, pinned ones included\?\nRight now that is 8 messages and 1 post\. /);
  assert.match(reply.text, /\*\*To clear \(4\):\*\*/);
  assert.match(reply.text, /3 more channels will not be cleared[\s\S]*\*\*Not cleared \(3\):\*\*/);
  assert.equal(reply.file, null);

  const text = await report(discord.press(discord.moderator, confirm, token));
  assert.match(text, /^Deleted 8 messages, 1 thread and 1 post in a clear of 4 channels\.\n/);
  assert.equal(lines(text).length, 4);
  assert.deepEqual(left([plain, news, voice]), [0, 0, 0]);
  assert.deepEqual(discord.threads, []);
  assert.deepEqual(left([stage, noBot, noPerson, outside]), [2, 2, 2, 2]);
  assert.equal(discord.messages.length, 2);
});

test('S7.1: mentioned channels are cleared together, once each, and a category in which nothing can be cleared is refused', async (t) => {
  const { discord, ask, clear } = await several(t);
  const { parent, channels } = category(discord, 3, 2);
  const text = await clear(discord.moderator, { channel: channels[0]?.id ?? '', channels: `${named(channels.slice(0, 2)).replaceAll(' ', '')}, ${channels[1]?.id}` });
  assert.match(text, /^Deleted 4 messages in a clear of 2 channels\./);
  assert.deepEqual(left(channels), [0, 0, 2]);

  const empty = discord.addChannel('empty', { type: 4 });
  assert.match((await ask(discord.moderator, 'clear', { channel: empty.id })).reply.text, /^None of these channels can be cleared\./);
  assert.match((await ask(discord.member, 'clear', { channel: parent.id })).reply.text, /^None of these channels can be cleared\./);
  for (const channels of ['general', '#general', `<#${parent.id}> x`, ' ']) assert.match((await ask(discord.moderator, 'clear', { channels })).reply.text, /^I cannot read what was given as `channels`/);
  assert.deepEqual(left(channels), [0, 0, 2]);
});

test('S7.1: one channel left of a category is cleared like a single one, and the others are named with the reason', async (t) => {
  const { discord, ask, report } = await several(t);
  const { parent, channels } = category(discord, 1, 2);
  discord.addChannel('stage', { type: 13, parentId: parent.id });
  const { reply, token, confirm } = await ask(discord.moderator, 'clear', { channel: parent.id });
  assert.match(reply.text, new RegExp(`^Delete every message in <#${channels[0]?.id}>, pinned ones included\\?`));
  assert.match(reply.text, /1 more channel will not be cleared/);
  assert.match(await report(discord.press(discord.moderator, confirm, token)), /^Deleted 2 messages from <#\d+>\. The channel is clean\.$/);
});

test('S7.2: a channel added to the category after the preview is not cleared', async (t) => {
  const { discord, ask, report } = await several(t);
  const { parent, channels } = category(discord, 2, 2);
  const { token, confirm } = await ask(discord.moderator, 'clear', { channel: parent.id });
  const added = discord.addChannel('added', { parentId: parent.id });
  discord.post(2, { to: added, daysOld: 1 });
  assert.match(await report(discord.press(discord.moderator, confirm, token)), /in a clear of 2 channels/);
  assert.deepEqual(left([...channels, added]), [0, 0, 2]);
});

test('S7.3: 100 channels are taken, 101 are refused with the limit', async (t) => {
  const { discord, ask } = await several(t);
  const groups = [50, 50].map((count, i) => category(discord, count, 0, `g${i}-`));
  const channels = named(groups.map((g) => g.parent));
  const { reply } = await ask(discord.moderator, 'clear', { channels });
  assert.match(reply.text, /^Delete every message in each of these 100 channels, pinned ones included\?/);
  assert.ok(discord.requests.filter((r) => r.path.includes(`/members/${discord.moderator}`)).length <= 2, 'not one question about the person for each channel');

  const refused = await ask(discord.moderator, 'clear', { channel: discord.channelId, channels });
  assert.equal(refused.reply.text, 'One clear can have at most 100 channels. Nothing was deleted.');
  assert.equal(refused.reply.buttons.length, 0);
});

test('S7.3: an 11th unfinished clear is refused with the limit, at the preview and at Confirm', async (t) => {
  const { discord, folder, ask, text } = await several(t);
  const { channels } = category(discord, 12, 2);
  const { letAllGo } = gate(discord);
  const early = await ask(discord.moderator, 'clear', { channel: channels[10]?.id ?? '' });
  for (const { id } of channels.slice(0, 10)) await ask(discord.moderator, 'clear', { channel: id, 'skip-confirmation': true });
  await until('ten clears', () => rows(folder, 'SELECT id FROM clear').length === 10);

  const limit = /^This server already has 10 clears that have not ended\./;
  assert.match((await ask(discord.moderator, 'clear', { channel: channels[11]?.id ?? '' })).reply.text, limit);
  const pressed = discord.press(discord.moderator, early.confirm, early.token);
  await until('the refusal', () => limit.test(text(pressed) ?? ''));
  assert.equal(rows(folder, 'SELECT id FROM clear').length, 10);

  letAllGo();
  await until('the end', () => rows(folder, "SELECT id FROM clear WHERE status = 'finished'").length === 10);
  assert.deepEqual(left(channels), [...Array(10).fill(0), 2, 2]);
  assert.match((await ask(discord.moderator, 'clear', { channel: channels[11]?.id ?? '' })).reply.text, /^Delete every message/);
});

test('S7.4: at most 3 channels of a server are cleared at a time, also over several clears', async (t) => {
  const { discord, ask, report, listed } = await several(t);
  const { parent, channels } = category(discord, 5, 2);
  const single = discord.addChannel('single');
  discord.post(2, { to: single, daysOld: 1 });
  const { started, letGo, letAllGo } = gate(discord);
  const { token } = await ask(discord.moderator, 'clear', { channel: parent.id, 'skip-confirmation': true });
  await until('three channels', () => started.length === 3);
  const other = await ask(discord.moderator, 'clear', { channel: single.id, 'skip-confirmation': true });
  await wait(100);
  assert.deepEqual([...started].sort(), channels.slice(0, 3).map((c) => c.id));
  const { text } = await listed();
  assert.match(text, /Clearing 5 channels: 0 messages deleted so far\. Ended: 0, in work: 3, waiting: 2\./);
  assert.match(text, new RegExp(`Waiting for other clears to end: <#${single.id}>`));

  letGo(channels[1]?.id ?? '');
  await until('the fourth', () => started.length === 4);
  await wait(50);
  assert.deepEqual(started.slice(3), [channels[3]?.id]);
  letGo(channels[3]?.id ?? '');
  await until('the fifth', () => started.length === 5);
  assert.equal(started[4], channels[4]?.id);
  letAllGo();
  assert.match(await report(token), /^Deleted 10 messages in a clear of 5 channels\.\n/);
  assert.match(await report(other.token), /^Deleted 2 messages from/);
  assert.equal(started.at(-1), single.id);
});

test('S7.4: a channel not started within the hour is left untouched and named, and those that had started are finished', async (t) => {
  const { discord, folder, ask, report } = await several(t, { starting: 400 });
  const { parent, channels } = category(discord, 5, 2);
  const { started, letAllGo } = gate(discord);
  const { token } = await ask(discord.moderator, 'clear', { channel: parent.id, 'skip-confirmation': true });
  await until('the hour to be over', () => rows(folder, "SELECT 1 FROM clear_target WHERE state = 'cancelled'").length === 2);
  letAllGo();
  const text = await report(token);
  assert.match(text, /^Deleted 6 messages in a clear of 5 channels\. 2 channels not cleared to the end:\n/);
  assert.deepEqual(lines(text).slice(0, 2), channels.slice(3).map((c) => `- Deleted 0 messages from <#${c.id}>. Not started within an hour after it was confirmed, so it was left alone.`));
  assert.deepEqual(left(channels), [0, 0, 0, 2, 2]);
  assert.equal(started.length, 3);
});

test('S7.4: the hour also counts while the program is stopped, but not for a channel that had started', async (t) => {
  const { discord, folder, ask, start, stop, listed } = await several(t, { starting: 600 });
  const { parent, channels } = category(discord, 5, 2);
  const { started, letAllGo } = gate(discord);
  await ask(discord.moderator, 'clear', { channel: parent.id, 'skip-confirmation': true });
  await until('three channels', () => started.length === 3);
  const stopped = stop();
  letAllGo();
  await stopped;
  assert.equal(rows(folder, "SELECT 1 FROM clear_target WHERE state = 'pending'").length, 2);
  await wait(650);
  await start();
  await until('the end', () => rows(folder, "SELECT 1 FROM clear WHERE status = 'finished'").length === 1);
  assert.deepEqual(left(channels), [0, 0, 0, 2, 2]);
  assert.equal((await listed()).text.match(/Not started within an hour/g)?.length, 2);
});

test('S7.5: a waiting channel that the requester may no longer clear is left alone with that reason, and the others go on', async (t) => {
  const { discord, ask, report } = await several(t);
  const { parent, channels } = category(discord, 6, 2);
  const { started, letAllGo } = gate(discord);
  const { token } = await ask(discord.moderator, 'clear', { channel: parent.id, 'skip-confirmation': true });
  await until('three channels', () => started.length === 3);
  const [, , , taken, gone] = channels;
  assert.ok(taken && gone);
  taken.overwrites = [{ id: discord.moderator, type: 1, allow: '0', deny: manage }];
  discord.dispatch('CHANNEL_UPDATE', discord.otherChannel(taken));
  discord.others = discord.others.filter((c) => c !== gone);
  discord.dispatch('CHANNEL_DELETE', discord.otherChannel(gone));
  await ask(discord.moderator, 'clears');
  letAllGo();
  const text = await report(token);
  assert.deepEqual(lines(text).slice(0, 2), [
    `- Deleted 0 messages from <#${taken.id}>. Left alone, because the person who asked for it may no longer clear it.`,
    `- Deleted 0 messages from <#${gone.id}>. Stopped: Discord refused with code 10003.`,
  ]);
  assert.match(text, /^Deleted 8 messages in a clear of 6 channels\. 2 channels not cleared to the end:/);
  assert.deepEqual(left(channels), [0, 0, 0, 2, 2, 0]);
});

test('S7.5: someone who lost their role loses every waiting channel, and while Discord cannot say, the channels wait', async (t) => {
  const { discord, folder, ask, report } = await several(t);
  const { parent, channels } = category(discord, 5, 2);
  const { started, letAllGo } = gate(discord);
  const { token } = await ask(discord.moderator, 'clear', { channel: parent.id, 'skip-confirmation': true });
  await until('three channels', () => started.length === 3);
  const deletions = discord.intercept;
  let asked = 0;
  let fails = true;
  discord.intercept = (r) => {
    if (!r.path.endsWith(`/members/${discord.moderator}`) || !fails) return deletions(r);
    asked += 1;
    return { status: 500 };
  };
  letAllGo();
  // One check makes 3 requests for each of the 2 channels.
  await until('more than one check', () => asked > 9, 15_000);
  assert.deepEqual(left(channels).slice(0, 3), [0, 0, 0]);
  assert.equal(rows(folder, "SELECT 1 FROM clear_target WHERE state = 'pending'").length, 2);
  assert.deepEqual(left(channels).slice(3), [2, 2]);
  discord.memberRoles.set(discord.moderator, []);
  fails = false;
  const text = await report(token);
  assert.equal(text.match(/may no longer clear it/g)?.length, 2);
  assert.deepEqual(left(channels), [0, 0, 0, 2, 2]);
});

for (const [what, starting, says] of [['the right to clear', 60_000, /may no longer clear it/], ['the hour', 700, /hour/]] as const) {
  test(`S7.4, S7.5: a channel whose start cannot be saved is not cleared once ${what} is gone`, async (t) => {
    const { discord, folder, ask, report } = await several(t, { starting });
    const { parent, channels } = category(discord, 1, 3);
    const db = new DatabaseSync(join(folder.path, 'bot.sqlite'));
    let held = 0;
    discord.intercept = (r) => {
      // The question that comes with the channel's turn, which is the first one after the clear was saved.
      if (held === 0 && r.path.endsWith(`/members/${discord.moderator}`) && rows(folder, 'SELECT 1 FROM clear').length > 0) {
        db.exec('BEGIN IMMEDIATE');
        held = Date.now();
      }
      return null;
    };
    const { token } = await ask(discord.moderator, 'clear', { channel: parent.id, 'skip-confirmation': true });
    await until('the hour to pass while nothing can be saved', () => held > 0 && Date.now() - held > 1000);
    assert.deepEqual(left(channels), [3]);
    if (starting > 1000) discord.memberRoles.set(discord.moderator, []);
    db.exec('ROLLBACK');
    db.close();
    assert.match(await report(token), says);
    assert.deepEqual(left(channels), [3]);
  });
}

test('S7.4: before its first deletion a channel is saved as started, so a restart does not take it for untouched', async (t) => {
  const { discord, folder, ask, report } = await several(t);
  // Voice channels have no threads, whose step saves on its own before anything is deleted.
  const voice = discord.addChannel('talk', { type: 2 });
  discord.post(3, { to: voice, daysOld: 1 });
  const saved: unknown[] = [];
  discord.intercept = (r) => {
    if (r.path.endsWith('/bulk-delete')) saved.push(...rows(folder, 'SELECT t.state, c.status FROM clear_target t JOIN clear c ON c.id = t.clear_id'));
    return null;
  };
  const { token } = await ask(discord.moderator, 'clear', { channel: voice.id, 'skip-confirmation': true });
  assert.match(await report(token), /^Deleted 3 /);
  assert.deepEqual(saved.map((row) => ({ ...(row as object) })), [{ state: 'running', status: 'running' }]);
});

test('S7.5: channels that cannot be cleared any more at Confirm are dropped, and without any left nothing starts', async (t) => {
  const { discord, folder, ask, report, text } = await several(t);
  const { parent, channels } = category(discord, 3, 2);
  const { token, confirm } = await ask(discord.moderator, 'clear', { channel: parent.id });
  const again = await ask(discord.moderator, 'clear', { channel: parent.id });
  const [first] = channels;
  assert.ok(first);
  first.overwrites = [{ id: discord.moderator, type: 1, allow: '0', deny: manage }];
  discord.dispatch('CHANNEL_UPDATE', discord.otherChannel(first));
  const { letAllGo, started } = gate(discord);
  const pressed = discord.press(discord.moderator, confirm, token);
  await until('two channels', () => started.length === 2);
  assert.ok(discord.requests.some((r) => / 1 channel left alone, because that is no longer possible there\./.test(JSON.stringify(r.body))));

  const second = discord.press(discord.moderator, again.confirm, again.token);
  await until('the refusal', () => /^None of these channels can be cleared\./.test(text(second) ?? ''));
  assert.equal(rows(folder, 'SELECT 1 FROM clear').length, 1);
  letAllGo();
  assert.match(await report(pressed), /in a clear of 2 channels\./);
  assert.deepEqual(left(channels), [2, 0, 0]);
});

test('S7.6: with skip-confirmation the clear starts at once without counting, is recorded as skipped, and names what it leaves out', async (t) => {
  const { discord, folder, logged, ask, report } = await several(t);
  const { parent, channels } = category(discord, 2, 2);
  const stage = discord.addChannel('stage', { type: 13, parentId: parent.id });
  let counted = 0;
  discord.intercept = (r) => {
    if (r.method === 'GET' && /\/messages\?/.test(r.path) && !logged.some((line) => line.includes('clear.started'))) counted += 1;
    return null;
  };
  const { token } = await ask(discord.moderator, 'clear', { channel: parent.id, 'skip-confirmation': true });
  await report(token);
  assert.equal(counted, 0);
  assert.deepEqual(left(channels), [0, 0]);
  assert.deepEqual(rows(folder, 'SELECT confirmation FROM clear').map((r) => r.confirmation), ['skipped']);
  assert.ok(discord.replies.get(token)?.every((r) => r.private && r.buttons.length === 0));
  assert.ok(discord.replies.get(token)?.some((r) => r.text === `Not cleared (1):\n- <#${stage.id}>: I cannot clear this kind of channel`));
});

test('S7.6: without skip-confirmation, or with it switched off, nothing starts before Confirm', async (t) => {
  const { discord, folder, ask, report } = await several(t);
  const { parent, channels } = category(discord, 2, 2);
  for (const options of [{}, { 'skip-confirmation': false }] as GivenOptions[]) assert.notEqual((await ask(discord.moderator, 'clear', { channel: parent.id, ...options })).confirm, '');
  await wait(150);
  assert.deepEqual(discord.deletes(), []);
  assert.equal(rows(folder, 'SELECT 1 FROM clear').length, 0);
  const { token, confirm } = await ask(discord.moderator, 'clear', { channel: parent.id });
  await report(discord.press(discord.moderator, confirm, token));
  assert.deepEqual(left(channels), [0, 0]);
  assert.deepEqual(rows(folder, 'SELECT confirmation FROM clear').map((r) => r.confirmation), ['confirmed']);
});

test('S7.7: a preview and a report that are too long show the totals and the first channels, with everything in a text file', async (t) => {
  const { discord, ask, report } = await several(t);
  // Not more than needed: the library sends at most 50 requests a second, and each channel takes over ten.
  const groups = [30, 12].map((count, i) => category(discord, count, 1, `g${i}-`));
  const all = groups.flatMap((g) => g.channels);
  const hidden = discord.addChannel('secret-plans', { parentId: groups[0]?.parent.id ?? null, position: 99, overwrites: [{ id: discord.moderator, type: 1, allow: '0', deny: manage }] });
  const { reply, token, confirm } = await ask(discord.moderator, 'clear', { channels: named(groups.map((g) => g.parent)) });
  assert.ok(reply.text.length <= 2000);
  assert.match(reply.text, /^Delete every message in each of these 42 channels, pinned ones included\?\nRight now that is 42 messages\./);
  const shown = lines(reply.text);
  assert.ok(shown.length > 5);
  assert.deepEqual(shown, all.slice(0, shown.length).map((c) => `- <#${c.id}>: 1 message`));
  assert.match(reply.text, /\n… The rest is in the attached file\.$/);
  assert.equal(reply.file?.name, 'details.txt');
  // A channel that the person may not see is not named to them.
  assert.deepEqual(lines(reply.file?.text), [...all.map((c) => `- #${c.name}: 1 message`), `- channel ${hidden.id}: you need Manage Messages, View Channel, Read Message History there`]);
  assert.doesNotMatch(reply.file?.text ?? '', /\*\*|<#/);

  const pressed = discord.press(discord.moderator, confirm, token);
  const text = await report(pressed);
  assert.match(text, /^Deleted 42 messages in a clear of 42 channels\.\n/);
  assert.deepEqual(lines(discord.replies.get(pressed)?.[0]?.file?.text), all.map((c) => `- Deleted 1 message from #${c.name}. The channel is clean.`));
});

test('S7.7: where Discord refuses the file, the shortened text says so, and channels that were not shown cannot be confirmed', async (t) => {
  const { discord, ask } = await several(t);
  const { parent } = category(discord, 50);
  discord.intercept = (r) => (r.file ? { status: 403, body: { code: 50013, message: 'refused' } } : null);
  const { reply, confirm } = await ask(discord.moderator, 'clear', { channel: parent.id, before: '2099-01-01', from: 'people' });
  assert.match(reply.text, /^Delete /);
  assert.ok(reply.text.length <= 2000 && lines(reply.text).length < 50);
  assert.match(reply.text, /\n… The rest is missing, because I may not attach files here\. So this cannot be confirmed\. Name fewer channels, or let me attach files\.$/);
  assert.equal(reply.file, null);
  assert.equal(confirm, '');
  assert.deepEqual(reply.buttons.map((b) => b.label), ['Cancel']);
});

test('a clear of several channels can be cancelled as a whole: those in work stop, and the waiting ones stay untouched', async (t) => {
  const { discord, folder, ask, listed, report } = await several(t);
  const { parent, channels } = category(discord, 5, 2);
  const { started, letAllGo } = gate(discord);
  const { token } = await ask(discord.moderator, 'clear', { channel: parent.id, 'skip-confirmation': true });
  await until('three channels', () => started.length === 3);
  const list = await ask(discord.moderator, 'clears');
  discord.press(discord.moderator, list.reply.buttons.find((b) => b.label === 'Cancel 1')?.id ?? '', list.token);
  await until('the waiting ones to be cancelled', () => rows(folder, "SELECT 1 FROM clear_target WHERE state = 'cancelled'").length >= 2);
  letAllGo();
  await report(token);
  assert.deepEqual(left(channels).slice(3), [2, 2]);
  assert.equal(started.length, 3);
  assert.deepEqual(rows(folder, 'SELECT status FROM clear').map((r) => r.status), ['cancelled']);
  assert.match((await listed()).text, /Cancelled before the end\./);
});

test('after a kill, the channels that were in work go on first and the waiting ones follow', async (t) => {
  const { discord, folder, stop, start, listed } = await several(t);
  await stop();
  const { parent, channels } = category(discord, 6, 150);
  const bot = await program(discord, folder);
  const { started, letAllGo } = gate(discord);
  discord.command(discord.moderator, 'clear', { channel: parent.id, 'skip-confirmation': true });
  await until('three channels', () => started.length === 3);
  await bot.kill();
  letAllGo();
  const before = started.splice(0);
  await start();
  await until('the end', () => rows(folder, "SELECT 1 FROM clear WHERE status = 'finished'").length === 1, 20_000);
  assert.deepEqual(left(channels), [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(started.slice(0, 3).sort(), before.sort());
  assert.match((await listed()).text, /Deleted at least \d+ messages in a clear of 6 channels\./);
});

test('a channel that had started goes on before all that wait, also before those of an earlier clear', async (t) => {
  const { discord, folder, stop, start } = await several(t);
  await stop();
  const [one, two] = [category(discord, 4, 1, 'a'), category(discord, 4, 1, 'b')];
  const bot = await program(discord, folder);
  const { started, letAllGo } = gate(discord);
  for (const { parent } of [one, two]) {
    discord.command(discord.moderator, 'clear', { channel: parent.id, 'skip-confirmation': true });
    await until('the clear', () => rows(folder, 'SELECT 1 FROM clear_target').length === (parent === one.parent ? 4 : 8));
  }
  await until('three channels', () => started.length === 3);
  await bot.kill();
  letAllGo();
  const [ofOne, ofTwo] = [one.channels[3]?.id ?? '', two.channels[3]?.id ?? ''];
  // As it is left when Discord could not say, for the channels before them, whether the person may still clear.
  const db = new DatabaseSync(join(folder.path, 'bot.sqlite'));
  db.prepare("UPDATE clear_target SET state = CASE WHEN channel_id IN (?, ?) THEN 'running' ELSE 'pending' END").run(ofOne, ofTwo);
  db.close();
  // The deletions held back until now still reach Discord.
  await until('the held deletions', () => left(one.channels).filter((n) => n === 0).length === 3);
  for (const channel of one.channels) if (channel.messages.length === 0) discord.post(1, { to: channel, daysOld: 1 });
  const again = gate(discord);
  await start();
  await until('three channels again', () => again.started.length === 3);
  assert.ok(again.started.includes(ofOne), 'the started one of the first clear');
  again.letGo(ofOne);
  await until('the fourth', () => again.started.length >= 4);
  assert.ok(again.started.slice(0, 4).includes(ofTwo), 'the started one of the second clear');
  again.letAllGo();
  await until('the end', () => rows(folder, "SELECT 1 FROM clear WHERE status = 'finished'").length === 2, 20_000);
});

test('in the channel itself, a clear of several channels names none of them and nobody', async (t) => {
  const { discord, ask } = await several(t);
  const { parent, channels } = category(discord, 3, 2);
  // Something stays, so the message with the result stays too.
  if (channels[0]) discord.post(1, { to: channels[0], type: 1, daysOld: 1 });
  const { started, letAllGo } = gate(discord);
  const { token } = await ask(discord.moderator, 'clear', { channel: parent.id, 'skip-confirmation': true });
  await until('channels in work', () => started.length === 3);
  // Once the private reply cannot be changed any more, progress goes to the channel.
  discord.expired.add(token);
  letAllGo();
  const said = () => discord.messages.find((m) => m.author.id === discord.botId)?.content;
  const shown = await until('the public message', () => /has ended/.test(said() ?? '') && said());
  assert.equal(shown, 'Clearing 3 channels has ended: 6 messages deleted, 1 could not be deleted. Use /clears for details.');
  for (const hidden of [...channels.flatMap((c) => [c.name, c.id]), parent.name, discord.moderator]) assert.ok(!shown.includes(hidden));
});
