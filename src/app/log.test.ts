import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { Snowflake } from '../core/index.ts';
import { begin, until } from '../testing/bot.ts';
import { browser, type Running } from '../testing/browser.ts';
import type { Seen } from '../testing/discord.ts';

const day = 24 * 60 * 60 * 1000;
const quick = { saving: 20, firstRetry: 10, longestRetry: 50, privateProgress: 0, publicProgress: 0 };
/** The server's owner, who may change its settings and is not the moderator. */
const owner = '700' as Snowflake;
const serverB = '9100000000000001' as Snowflake;
const timeOut = 1n << 40n;
const manageChannels = 1n << 4n;

const isDeletion = (r: Seen): boolean => r.path.endsWith('/bulk-delete') || (r.method === 'DELETE' && r.path.includes('/messages/'));

async function running(t: TestContext) {
  const bot = await begin(t, quick, undefined, {}, { postingEvery: 20 });
  bot.discord.memberRoles.set(owner, []);
  return bot;
}

/** Recreating needs the bot to hold Manage Channels. */
function allowChannels({ discord }: Running): void {
  discord.rolePermissions.set(discord.moderatorRole, (discord.rolePermissions.get(discord.moderatorRole) ?? 0n) | manageChannels);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
}

/** Keeps Discord from answering what `held` picks, until released. */
function holding({ discord }: Running, held: (r: Seen) => boolean): () => void {
  let open = false;
  discord.intercept = async (r) => {
    while (held(r) && !open) await wait(5);
    return null;
  };
  return () => { open = true; };
}

const query = (folder: { path: string }, text: string): Record<string, unknown>[] => {
  const db = new DatabaseSync(join(folder.path, 'bot.sqlite'));
  try {
    return db.prepare(text).all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
};

/** A person signed in to the dashboard, and what they can do there with one server's settings and log. */
async function signedIn(bot: Running, userId: Snowflake = owner) {
  const person = browser(bot);
  await person.signIn(userId);
  const at = `/api/servers/${bot.discord.guildId}`;
  const settings = async () => (await person.open(`${at}/settings`)).json() as { general: { config: { logChannelId: string | null; timeZone: string }; revision: number }; clearing: { enabled: boolean } };
  const save = (feature: string, body: unknown) => person.open(`${at}/settings/${feature}`, { method: 'PUT', headers: { origin: 'http://localhost:8080', 'content-type': 'application/json' }, body });
  const logTo = async (channel: Snowflake | null) => {
    const saved = await save('general', { enabled: true, config: { logChannelId: channel, timeZone: 'UTC' }, revision: (await settings()).general.revision });
    assert.equal(saved.status, 200, saved.text);
  };
  const log = async () => (await person.open(`${at}/log`)).json().items as { kind: string; summary: string; posted: boolean; details: Record<string, unknown> }[];
  return { ...person, settings, save, logTo, log };
}

const postsTo = ({ discord }: Running, channel: { id: Snowflake }) => discord.requests.filter((r) => r.method === 'POST' && r.path === `/channels/${channel.id}/messages`);

test('S11.1 turning clearing off makes /clear answer that it is off, and stops a running clear', async (t) => {
  const bot = await running(t);
  const { discord, ask, confirmed, text } = bot;
  discord.post(300, { daysOld: 20 });
  const release = holding(bot, isDeletion);
  const token = await confirmed();
  await until('the clear to be at work', () => discord.requests.some(isDeletion));
  assert.match((await ask(owner, 'feature', { feature: 'clearing', state: 'off' })).reply.text, /Clearing is now off/);
  release();
  await until('the report', () => /Stopped, because clearing was turned off in this server\./.test(text(token) ?? ''), 10_000);
  assert.ok(discord.messages.length > 0, 'what was not yet deleted stays');
  assert.match((await ask(discord.moderator, 'clear')).reply.text, /Clearing is turned off in this server/);
  assert.match((await ask(owner, 'feature', { feature: 'clearing', state: 'on' })).reply.text, /Clearing is now on/);
  assert.match((await ask(discord.moderator, 'clear')).reply.text, /Method: in place/);
});

test('S11.1 a recreate that is already deleting is finished when clearing is turned off', async (t) => {
  const bot = await running(t);
  const { discord, ask } = bot;
  allowChannels(bot);
  const old = discord.addChannel('old');
  discord.post(3, { to: old });
  const deletesOld = (r: Seen): boolean => r.method === 'DELETE' && r.path === `/channels/${old.id}`;
  // The deletion gets no answer at first, so the bot has to decide again whether to go on.
  let released = false;
  discord.intercept = async (r) => {
    if (!deletesOld(r)) return null;
    while (!released) await wait(5);
    return bot.logged.some((line) => line.includes('"clear.waiting"')) ? null : { status: 502, body: {} };
  };
  const { confirm, token } = await ask(discord.moderator, 'clear', { channel: old.id, method: 'recreate' });
  discord.press(discord.moderator, confirm, token);
  await until('the old channel to be on its way out', () => discord.requests.some(deletesOld));
  await ask(owner, 'feature', { feature: 'clearing', state: 'off' });
  released = true;
  await until('the clear to end', () => query(bot.folder, 'SELECT status FROM clear')[0]?.status === 'finished', 10_000);
  assert.ok(!discord.others.some((one) => one.id === old.id));
});

test('S11.2 without Manage Server, /feature and saving on the dashboard are refused, and /settings links to the server’s page', async (t) => {
  const bot = await running(t);
  const { discord, ask } = bot;
  assert.match((await ask(discord.moderator, 'feature', { feature: 'clearing', state: 'off' })).reply.text, /You need \*\*Manage Server\*\*/);
  const person = await signedIn(bot, discord.moderator);
  for (const [feature, config] of [['clearing', {}], ['general', { logChannelId: null, timeZone: 'UTC' }]] as const) {
    assert.equal((await person.save(feature, { enabled: false, config, revision: 0 })).status, 403);
  }
  assert.equal((await person.open(`/api/servers/${discord.guildId}/settings`)).status, 403);
  assert.deepEqual(query(bot.folder, 'SELECT * FROM feature_setting'), []);
  assert.ok((await ask(owner, 'settings')).reply.text.includes(`<http://localhost:8080/#/servers/${discord.guildId}>`));
});

test('S11.3 of two admins who open the same settings, the second to save is refused and shown the first one’s', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const first = await signedIn(bot);
  const second = await signedIn(bot);
  const revision = (await first.settings()).general.revision;
  const change = (timeZone: string) => ({ enabled: true, config: { logChannelId: null, timeZone }, revision });
  assert.equal((await second.settings()).general.revision, revision);
  assert.equal((await first.save('general', change('Europe/Sofia'))).status, 200);
  const refused = await second.save('general', change('Asia/Tokyo'));
  assert.equal(refused.status, 409);
  assert.equal(refused.json().details.current.config.timeZone, 'Europe/Sofia');
  assert.equal((await second.settings()).general.config.timeZone, 'Europe/Sofia');
  assert.equal((await first.save('general', { enabled: true, config: { logChannelId: null, timeZone: 'Mars/Base' }, revision: revision + 1 })).status, 400);
  assert.equal((await first.save('general', { enabled: true, config: { logChannelId: discord.guildId, timeZone: 'UTC' }, revision: revision + 1 })).status, 400);
});

test('S11.4 a finished clear adds one log entry with its counts, posted to the log channel without notifying anyone, and shown', async (t) => {
  const bot = await running(t);
  const { discord, clear, stop, start } = bot;
  const channel = discord.addChannel('log');
  const person = await signedIn(bot);
  await person.logTo(channel.id);
  discord.post(3);
  await clear();
  const [post] = await until('the entry to be posted', () => postsTo(bot, channel).length > 0 && postsTo(bot, channel));
  const sent = post?.body as { content: string; allowed_mentions: unknown };
  assert.deepEqual(sent.allowed_mentions, { parse: [] });
  assert.equal(sent.content, `A clear finished\nChannel: <#${discord.channelId}>\nMethod: in place\nAsked by: <@${discord.moderator}>\nMessages deleted: 3\nCould not be deleted: 0\nThreads deleted: 0\nThreads kept: 0\nChannels replaced: 0\nNumber of channels: 1\nChannels with a problem: 0\nChannels not cleared: 0`);
  const items = await until('it to be noted as posted', async () => { const found = await person.log(); return found[0]?.posted && found; });
  assert.deepEqual([items.length, items[0]?.kind, items[0]?.details.deleted, items[0]?.details.channel1], [1, 'clear', 3, discord.channelId]);
  // A restart posts it no second time.
  await stop();
  await start();
  await wait(100);
  assert.equal(postsTo(bot, channel).length, 0);
});

test('S11.5 with the log channel deleted the entry shows as not posted, and it is posted once another is set', async (t) => {
  const bot = await running(t);
  const { discord, clear, logged } = bot;
  const gone = discord.addChannel('log');
  const person = await signedIn(bot);
  await person.logTo(gone.id);
  discord.removeChannel(gone);
  discord.post(2);
  await clear();
  await until('the post to fail', () => logged.some((line) => line.includes('"log.notPosted"')));
  assert.deepEqual((await person.log()).map((entry) => entry.posted), [false]);
  const next = discord.addChannel('log-again');
  await until('the new channel to be known', async () => (await person.save('general', { enabled: true, config: { logChannelId: next.id, timeZone: 'UTC' }, revision: (await person.settings()).general.revision })).status === 200);
  await until('the entry to be posted there', () => postsTo(bot, next).length === 1);
  await until('it to show as posted', async () => (await person.log())[0]?.posted);
});

test('S11.6 someone who cannot see a channel does not get its ID in the log', async (t) => {
  const bot = await running(t);
  const { discord, clear } = bot;
  const hidden = discord.addChannel('hidden', { overwrites: [{ id: discord.helper, type: 1, allow: '0', deny: String(1n << 10n) }] });
  discord.rolePermissions.set(discord.helperRole, (discord.rolePermissions.get(discord.helperRole) ?? 0n) | timeOut);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: { id: discord.helperRole, name: 'Helper', position: 1, permissions: String(discord.rolePermissions.get(discord.helperRole)), managed: false } });
  discord.post(2, { to: hidden });
  discord.commandsIn = hidden.id;
  await clear();
  const helper = await signedIn(bot, discord.helper);
  const items = await until('the entry to be listed for them', async () => { const found = await helper.log(); return found?.length > 0 && found; });
  assert.equal(items[0]?.details.deleted, 2);
  assert.ok(!('channel1' in (items[0]?.details ?? {})));
  assert.ok(!JSON.stringify(items).includes(hidden.id));
  assert.equal((await (await signedIn(bot)).log())[0]?.details.channel1, hidden.id);
  // Without the right to see the history there is no log at all.
  const member = await signedIn(bot, discord.member);
  assert.equal((await member.open(`/api/servers/${discord.guildId}/log`)).status, 403);
});

test('S11.7 recreating the log channel makes the setting point to the new one', async (t) => {
  const bot = await running(t);
  const { discord, ask, text } = bot;
  allowChannels(bot);
  const old = discord.addChannel('log');
  const person = await signedIn(bot);
  await person.logTo(old.id);
  discord.post(2, { to: old });
  const { confirm, token } = await ask(discord.moderator, 'clear', { channel: old.id, method: 'recreate' });
  discord.press(discord.moderator, confirm, token);
  await until('the clear to end', () => query(bot.folder, 'SELECT status FROM clear')[0]?.status === 'finished', 10_000);
  const made = discord.others.find((one) => one.name === 'log');
  assert.ok(made && made.id !== old.id, text(token));
  assert.equal((await person.settings()).general.config.logChannelId, made.id);
  await until('the entry to be posted in the new channel', () => postsTo(bot, made).length === 1);
});

test('S11.8 log entries and ended clears 91 days old are deleted, and those 89 days old are kept', async (t) => {
  const bot = await running(t);
  const { discord, folder, clear, stop, start } = bot;
  discord.post(2);
  await clear();
  const kept = () => [query(folder, 'SELECT id FROM log_entry').length, query(folder, 'SELECT id FROM clear').length];
  await stop();
  discord.advance(89 * day);
  await start();
  await until('the bot to have looked', () => discord.requests.some((r) => r.method === 'PUT'));
  await wait(200);
  assert.deepEqual(kept(), [1, 1]);
  await stop();
  discord.advance(2 * day);
  await start();
  await until('both to be deleted', () => kept().every((count) => count === 0));
});

test('S11.9 a damaged settings row turns off only that feature in only that server, and is logged', async (t) => {
  const bot = await running(t);
  const { discord, folder, ask, logged } = bot;
  discord.invite(serverB);
  const other = discord.addChannel('b', { guildId: serverB });
  await ask(owner, 'feature', { feature: 'clearing', state: 'on' });
  query(folder, `INSERT INTO guild (id, joined_at) VALUES ('${serverB}', 0) ON CONFLICT DO NOTHING`);
  query(folder, `UPDATE feature_setting SET config = 'not json' WHERE guild_id = '${discord.guildId}' AND feature = 'clearing'`);
  discord.post(2);
  assert.match((await ask(discord.moderator, 'clear')).reply.text, /Clearing is turned off in this server/);
  assert.equal(logged.filter((line) => line.includes('"settings.damaged"')).length, 1);
  discord.commandsIn = other.id;
  discord.post(2, { to: other });
  assert.match((await ask(discord.moderator, 'clear')).reply.text, /Method: in place/);
  discord.commandsIn = discord.channelId;
  // Saving it again repairs it.
  await ask(owner, 'feature', { feature: 'clearing', state: 'on' });
  assert.match((await ask(discord.moderator, 'clear')).reply.text, /Method: in place/);
});

test('S11.1 a recreate cancelled before the old channel is deleted says that clearing was turned off', async (t) => {
  const bot = await running(t);
  const { discord, ask, text } = bot;
  allowChannels(bot);
  const old = discord.addChannel('old');
  discord.post(3, { to: old });
  const makes = (r: Seen): boolean => r.method === 'POST' && r.path === `/guilds/${discord.guildId}/channels`;
  const release = holding(bot, makes);
  const { confirm, token } = await ask(discord.moderator, 'clear', { channel: old.id, method: 'recreate' });
  discord.press(discord.moderator, confirm, token);
  await until('the new channel to be asked for', () => discord.requests.some(makes));
  await ask(owner, 'feature', { feature: 'clearing', state: 'off' });
  release();
  await until('the report', () => /Clearing was turned off in this server\. Nothing was changed/.test(text(token) ?? ''), 10_000);
  assert.ok(!discord.requests.some((r) => r.method === 'DELETE' && r.path === `/channels/${old.id}`), 'the old channel stays');
});

test('S11.4 an entry is posted once even while the database cannot note that it was', async (t) => {
  const bot = await running(t);
  const { discord, folder, clear } = bot;
  const person = await signedIn(bot);
  await person.logTo(discord.office.id);
  let lock: DatabaseSync | null = null;
  discord.intercept = (r) => {
    if (lock === null && r.method === 'POST' && r.path === `/channels/${discord.office.id}/messages`) {
      lock = new DatabaseSync(join(folder.path, 'bot.sqlite'));
      lock.exec('BEGIN IMMEDIATE');
    }
    return null;
  };
  discord.post(2);
  await clear();
  await until('the first post', () => lock !== null);
  await wait(1000);
  const held = lock as unknown as DatabaseSync;
  held.exec('ROLLBACK');
  held.close();
  await until('the post to be noted', () => query(folder, 'SELECT posted_at FROM log_entry')[0]?.posted_at !== null, 10_000);
  await wait(200);
  assert.equal(postsTo(bot, discord.office).length, 1);
});

const waiting = (folder: { path: string }, id: string, guild: string, summary = id) =>
  query(folder, `INSERT INTO log_entry (id, guild_id, kind, summary, details, created_at, posted_at, attempts, next_attempt_at) VALUES ('${id}', '${guild}', 'clear', '${summary}', '{}', ${Date.now()}, NULL, 0, 0)`);

test('S11.4 one server waiting on Discord does not hold back the log of another', async (t) => {
  const bot = await running(t);
  const { discord, folder } = bot;
  const person = await signedIn(bot);
  await person.logTo(discord.office.id);
  discord.invite(serverB);
  const other = discord.addChannel('b', { guildId: serverB });
  await wait(200);
  const release = holding(bot, (r) => r.method === 'POST' && r.path === `/channels/${discord.office.id}/messages`);
  waiting(folder, 'a1', discord.guildId);
  await until('the post for the first server to be waiting', () => postsTo(bot, discord.office).length === 1);
  query(folder, `INSERT INTO guild (id, joined_at) VALUES ('${serverB}', 0) ON CONFLICT DO NOTHING`);
  query(folder, `INSERT INTO feature_setting (guild_id, feature, enabled, config, revision) VALUES ('${serverB}', 'general', 1, '{"logChannelId":"${other.id}","timeZone":"UTC"}', 1)`);
  waiting(folder, 'b1', serverB);
  await until('the other server’s post', () => postsTo(bot, other).length === 1);
  release();
});
