import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { Snowflake } from '../core/index.ts';
import { begin, until } from '../testing/bot.ts';
import { browser, type Running } from '../testing/browser.ts';
import type { FakeRow } from '../testing/discord.ts';
import { openPage } from '../testing/page.ts';

const owner = '700' as Snowflake;
const [red, blue, high, managed, botRole] = ['801', '802', '820', '805', '810'] as Snowflake[] as [Snowflake, Snowflake, Snowflake, Snowflake, Snowflake];
const manageServer = 1n << 5n;
const manageRoles = 1n << 28n;

interface Option { roleId: Snowflake; label: string; emoji: string | null }
interface View { id: string; channelId: Snowflake; messageId: Snowflake | null; missing: boolean; text: string; style: string; onePick: boolean; options: Option[] }

const offer = (roleId: Snowflake, label: string, emoji: string | null = null): Option => ({ roleId, label, emoji });
const colours = [offer(red, 'Red'), offer(blue, 'Blue', '🔵')];

/** Sends what a signed-in person's browser sends. */
async function signedIn(bot: Running, userId: Snowflake) {
  const person = browser(bot);
  await person.signIn(userId);
  const at = `/api/servers/${bot.discord.guildId}/self-roles`;
  const headers = { origin: 'http://localhost:8080', 'content-type': 'application/json' };
  const input = (changes: Record<string, unknown> = {}) => ({ channelId: bot.discord.channelId, text: 'Pick a colour', style: 'buttons', onePick: false, options: colours, ...changes });
  const create = (changes: Record<string, unknown> = {}) => person.open(at, { method: 'POST', headers, body: input(changes) });
  const made = async (changes: Record<string, unknown> = {}): Promise<View> => {
    const answer = await create(changes);
    assert.equal(answer.status, 201, answer.text);
    return answer.json();
  };
  const update = (id: string, changes: Record<string, unknown> = {}) => person.open(`${at}/${id}`, { method: 'PUT', headers, body: input(changes) });
  const remove = (id: string) => person.open(`${at}/${id}`, { method: 'DELETE', headers });
  const list = async (): Promise<View[]> => (await person.open(at)).json();
  return { person, create, made, update, remove, list };
}

/** The bot with a role of its own above the ones to be chosen, and the server's owner signed in. */
async function running(t: TestContext) {
  const bot = await begin(t);
  const { discord } = bot;
  discord.memberRoles.set(owner, []);
  const addRole = (id: Snowflake, name: string, position: number, isManaged = false) => {
    discord.extraRoles.push({ id, name, position, managed: isManaged });
    discord.dispatch('GUILD_ROLE_CREATE', { guild_id: discord.guildId, role: { ...discord.role(id, name, position), managed: isManaged } });
  };
  discord.rolePermissions.set(botRole, manageRoles);
  addRole(red, 'Red', 1);
  addRole(blue, 'Blue', 1);
  addRole(managed, 'Managed', 1, true);
  addRole(botRole, 'Bot', 10);
  addRole(high, 'High', 20);
  discord.memberRoles.set(discord.botId, [discord.moderatorRole, botRole]);
  discord.updateMember(discord.botId);
  const admin = await signedIn(bot, owner);
  const enable = async () => {
    const answer = discord.command(owner, 'feature', { feature: 'selfRoles', state: 'on' });
    await until('self roles on', () => bot.text(answer));
  };
  await enable();

  const shown = (id: Snowflake | null) => discord.messages.find((one) => one.id === id);
  const buttons = (rows: FakeRow[] = []) => rows.flatMap((row) => row.components);
  /** Presses or picks, and waits for what the member is told. */
  const choose = async (view: View, id: string, values?: string[], user = discord.member) => {
    const token = discord.choose(user, view.messageId as Snowflake, id, values);
    return until('an answer to the choice', () => bot.text(token));
  };
  const held = (user = discord.member) => [...(discord.memberRoles.get(user) ?? [])].sort();
  return { ...bot, ...admin, running: bot, addRole, shown, buttons, choose, held };
}

test('S20.1 a button gives its role and takes it away again; a menu leaves exactly what was chosen', async (t) => {
  const { discord, made, shown, buttons, choose, held } = await running(t);
  discord.memberRoles.set(discord.member, [high]);
  const view = await made();
  assert.equal(shown(view.messageId)?.content, 'Pick a colour');
  assert.deepEqual(buttons(shown(view.messageId)?.components).map((one) => [one.custom_id, one.label, one.emoji?.name]), [
    [`selfrole:${red}`, 'Red', undefined], [`selfrole:${blue}`, 'Blue', '🔵'],
  ]);
  assert.equal(await choose(view, `selfrole:${red}`), `You now have <@&${red}>.`);
  assert.equal(await choose(view, `selfrole:${blue}`), `You now have <@&${blue}>.`);
  assert.deepEqual(held(), [red, blue, high]);
  assert.equal(await choose(view, `selfrole:${red}`), `You no longer have <@&${red}>.`);
  assert.deepEqual(held(), [blue, high]);

  const menu = await made({ style: 'menu', options: colours });
  const [list] = buttons(shown(menu.messageId)?.components);
  assert.deepEqual([list?.type, list?.max_values, list?.options?.map((one) => one.value)], [3, 2, [red, blue]]);
  await choose(menu, 'selfrole', [red]);
  assert.deepEqual(held(), [red, high]);
  await choose(menu, 'selfrole', [red, blue]);
  assert.deepEqual(held(), [red, blue, high]);
  await choose(menu, 'selfrole', []);
  // What the message does not offer stays.
  assert.deepEqual(held(), [high]);
});

test('S20.2 with one pick only, a second choice takes the first away, also when both come at once', async (t) => {
  const { discord, made, shown, buttons, choose, held } = await running(t);
  const view = await made({ onePick: true });
  await choose(view, `selfrole:${red}`);
  assert.equal(await choose(view, `selfrole:${blue}`), `You now have <@&${blue}>. You no longer have <@&${red}>.`);
  assert.deepEqual(held(), [blue]);

  discord.memberRoles.set(discord.member, []);
  // Changing a role is slow here, so the second press is looked at while the first is still at work.
  discord.intercept = async (request) => {
    if (request.method === 'PUT' && request.path.includes('/roles/')) await wait(150);
    return null;
  };
  await Promise.all([choose(view, `selfrole:${red}`), choose(view, `selfrole:${blue}`)]);
  assert.equal(held().length, 1);
  discord.intercept = () => null;

  const menu = await made({ style: 'menu', onePick: true });
  assert.equal(buttons(shown(menu.messageId)?.components)[0]?.max_values, 1);
  discord.memberRoles.set(discord.member, [red]);
  await choose(menu, 'selfrole', [blue]);
  assert.deepEqual(held(), [blue]);
});

test('S20.3 offering needs Manage Server and Manage Roles, and only roles below the person and the bot', async (t) => {
  const { discord, running: bot, create, list } = await running(t);
  const allow = (bits: bigint) => {
    discord.rolePermissions.set(discord.helperRole, bits);
    discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.helperRole, 'Helper', 2) });
  };
  const refused = async (answer: Promise<{ status: number; text: string }>, status: number, says: RegExp) => {
    const got = await answer;
    assert.equal(got.status, status, got.text);
    assert.match(got.text, says);
  };
  const helper = await signedIn(bot, discord.helper);
  allow(manageRoles);
  await refused(helper.create(), 403, /Manage Server/);
  allow(manageServer);
  await refused(helper.create(), 403, /Manage Roles/);
  allow(manageServer | manageRoles);
  await refused(helper.create({ options: [offer(high, 'High')] }), 403, /your highest role/);
  await refused(create({ options: [offer(red, 'Red'), offer(high, 'High')] }), 409, /above mine/);
  await refused(create({ options: [offer(managed, 'Managed')] }), 400, /integration/);
  assert.deepEqual(await list(), []);
  assert.equal(discord.messages.length, 0);
  assert.equal((await helper.create()).status, 201);
});

test('S20.3 a role that has moved above the bot is not given, and nothing is taken for it', async (t) => {
  const { discord, made, choose, held } = await running(t);
  const view = await made({ onePick: true });
  await choose(view, `selfrole:${red}`);
  discord.extraRoles.find((one) => one.id === blue)!.position = 15;
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(blue, 'Blue', 15) });
  await wait(50);
  assert.match(await choose(view, `selfrole:${blue}`), /could not give or take <@&802>/);
  assert.deepEqual(held(), [red]);
});

test('S20.4 editing changes the posted message, and removing it deletes the message', async (t) => {
  const { discord, made, update, remove, list, shown, buttons, choose, held } = await running(t);
  const view = await made();
  const changed = await update(view.id, { text: 'Pick one', onePick: true, options: [offer(blue, 'Sky')] });
  assert.equal(changed.status, 200, changed.text);
  assert.equal(discord.messages.length, 1);
  assert.equal(shown(view.messageId)?.content, 'Pick one');
  assert.deepEqual(buttons(shown(view.messageId)?.components).map((one) => one.label), ['Sky']);
  // A press on what it offered before changes nothing.
  assert.match(await choose(view, `selfrole:${red}`), /no longer offers that/);
  assert.deepEqual(held(), []);

  const style = await update(view.id, { style: 'menu' });
  assert.equal(style.status, 400, style.text);
  const gone = await remove(view.id);
  assert.equal(gone.status, 200, gone.text);
  assert.equal(discord.messages.length, 0);
  assert.deepEqual(await list(), []);
});

test('S20.4 moving it to another channel posts it there and deletes the old one', async (t) => {
  const { discord, made, update } = await running(t);
  const view = await made();
  const moved = await update(view.id, { channelId: discord.office.id });
  assert.equal(moved.status, 200, moved.text);
  assert.equal(discord.messages.length, 0);
  assert.equal(discord.office.messages.length, 1);
  assert.equal(moved.json().messageId, discord.office.messages[0]?.id);
});

test('S20.4 a message deleted by hand is marked as gone', async (t) => {
  const { discord, made, list } = await running(t);
  const view = await made();
  discord.dispatch('MESSAGE_DELETE', { id: view.messageId, channel_id: discord.channelId, guild_id: discord.guildId });
  await until('the mark', async () => (await list())[0]?.missing);
});

test('S20.4 the dashboard posts, changes and removes', async (t) => {
  const { discord, person, running: bot, shown } = await running(t);
  const page = await openPage(t, person, '#/servers/100');
  const section = page.one((one) => one.attributes.get('id') === 'selfRoles');
  assert.match(section.text, /There are no such messages\./);
  section.named('selfRoleChannel').value = discord.channelId;
  section.named('selfRoleText').value = 'From the page';
  section.named('selfRoleStyle').value = 'buttons';
  section.named(`offer-${red}`).checked = true;
  section.named(`emoji-${red}`).value = ' 🔴 ';
  await section.button('Post message').click();
  assert.match(section.text, /Posted\./);
  const [message] = bot.discord.messages;
  assert.equal(message?.content, 'From the page');
  await section.button('Change').click();
  section.named('selfRoleText').value = 'Changed on the page';
  await section.button('Save changes').click();
  assert.equal(shown(message!.id)?.content, 'Changed on the page');
  await section.button('Remove').click();
  assert.match(section.text, /Removed\./);
  assert.equal(discord.messages.length, 0);
});

test('S20.5 the preview of a clear says how many of these messages the channel holds', async (t) => {
  const { discord, made, ask } = await running(t);
  discord.post(3);
  assert.doesNotMatch((await ask()).reply.text, /choose roles/);
  await made();
  await made({ style: 'menu' });
  assert.match((await ask()).reply.text, /This channel holds 2 messages where members choose roles\./);
});

test('S20.5 a clear that deletes such a message leaves it marked as gone', async (t) => {
  const { discord, made, clear, list } = await running(t);
  const view = await made();
  await clear();
  assert.equal(discord.messages.length, 0);
  // Discord tells the bot of each message it deletes.
  discord.dispatch('MESSAGE_DELETE_BULK', { ids: [view.messageId], channel_id: discord.channelId, guild_id: discord.guildId });
  await until('the mark', async () => (await list())[0]?.missing);
});

test('S20.6 a 26th option and a 51st message are refused', async (t) => {
  const { discord, create, list } = await running(t);
  const many = Array.from({ length: 26 }, (_, i) => offer(String(900 + i) as Snowflake, `Role ${i}`));
  const over = await create({ options: many });
  assert.equal(over.status, 400, over.text);
  assert.match(over.text, /at most 25/);
  for (let i = 0; i < 50; i += 1) assert.equal((await create()).status, 201);
  const last = await create();
  assert.equal(last.status, 429, last.text);
  assert.equal((await list()).length, 50);
  assert.equal(discord.messages.length, 50);
});

/** Also lets the bot manage channels. `replace` recreates a channel and answers the new one. */
async function recreating(t: TestContext) {
  const bot = await running(t);
  const { discord, ask, text } = bot;
  discord.rolePermissions.set(discord.moderatorRole, (discord.rolePermissions.get(discord.moderatorRole) ?? 0n) | (1n << 4n));
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(discord.moderatorRole, 'Moderator', 1) });
  const room = discord.addChannel('plans');
  const replace = async () => {
    const { token, confirm } = await ask(owner, 'clear', { method: 'recreate', channel: room.id });
    assert.notEqual(confirm, '', text(token));
    discord.press(owner, confirm, token);
    await until('the report', () => /^Replaced/.test(text(token) ?? ''), 10_000);
    return discord.others.find((one) => one.name === 'plans')!.id;
  };
  return { ...bot, room, replace };
}

/** Holds back the next request of this kind until `release` is called, then gives it `answer` if there is one. */
function hold(discord: Running['discord'], method: string, path: RegExp, answer: { status: number; body: unknown } | null = null) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let held = false;
  discord.intercept = async (request) => {
    if (!held && request.method === method && path.test(request.path)) {
      held = true;
      await gate;
      return answer;
    }
    return null;
  };
  return { waiting: () => until('the held request', () => held), release: () => release() };
}

test('S20.5 a recreate leaves the record on the new channel, marked as gone', async (t) => {
  const { room, replace, made, list } = await recreating(t);
  await made({ channelId: room.id });
  const next = await replace();
  assert.notEqual(next, room.id);
  assert.deepEqual((await list()).map((one) => [one.channelId, one.missing]), [[next, true]]);
});

test('S20.4 a recreate that happens while a change is being saved is not undone', async (t) => {
  const { discord, room, replace, made, update, list } = await recreating(t);
  const view = await made({ channelId: room.id });
  const held = hold(discord, 'PATCH', /\/messages\/\d+$/);
  const changing = update(view.id, { channelId: room.id, text: 'Changed' });
  await held.waiting();
  const next = await replace();
  held.release();
  assert.equal((await changing).status, 200);
  assert.deepEqual((await list()).map((one) => [one.channelId, one.missing, one.text]), [[next, true, 'Changed']]);
});

test('S20.4 a recreate that happens while a message is being posted is not undone', async (t) => {
  const { discord, room, replace, create, list } = await recreating(t);
  // Discord took the message before the channel went, and its answer is still on the way.
  const held = hold(discord, 'POST', new RegExp(`^/channels/${room.id}/messages$`), { status: 200, body: { id: '900000000000000001' } });
  const making = create({ channelId: room.id });
  await held.waiting();
  const next = await replace();
  held.release();
  assert.equal((await making).status, 201);
  assert.deepEqual((await list()).map((one) => [one.channelId, one.missing]), [[next, true]]);
});

test('S20.4 a deletion noticed while a change is being saved stands', async (t) => {
  const { discord, made, update, list } = await running(t);
  const view = await made();
  const held = hold(discord, 'PATCH', /\/messages\/\d+$/);
  const changing = update(view.id, { text: 'Changed' });
  await held.waiting();
  discord.dispatch('MESSAGE_DELETE', { id: view.messageId, channel_id: discord.channelId, guild_id: discord.guildId });
  await until('the mark', async () => (await list())[0]?.missing);
  held.release();
  assert.equal((await changing).status, 200);
  assert.equal((await list())[0]?.missing, true);
});

test('S20.2 when the other role cannot be given, the one that was taken comes back', async (t) => {
  const { discord, made, choose, held } = await running(t);
  discord.memberRoles.set(discord.member, [red]);
  const view = await made({ onePick: true });
  discord.intercept = (request) => (request.method === 'PUT' && request.path.endsWith(`/roles/${blue}`) ? { status: 403, body: { code: 50013, message: 'refused' } } : null);
  assert.match(await choose(view, `selfrole:${blue}`), /could not give or take <@&802>/);
  assert.deepEqual(held(), [red]);
});

test('S20.2 when the other role may have been given after all, nothing is given back', async (t) => {
  const { discord, made, choose, held } = await running(t);
  discord.memberRoles.set(discord.member, [red]);
  const view = await made({ onePick: true });
  // Discord gives the role and then fails to say so.
  discord.intercept = (request) => {
    if (request.method !== 'PUT' || !request.path.endsWith(`/roles/${blue}`)) return null;
    discord.memberRoles.set(discord.member, [...held(), blue]);
    return { status: 502, body: {} };
  };
  await choose(view, `selfrole:${blue}`);
  assert.deepEqual(held(), [blue]);
});

test('S20 an emoji is one emoji', async (t) => {
  const { create } = await running(t);
  for (const emoji of ['🔴', '❤', '1️⃣', '🇧🇬', '👨‍👩‍👧', '<:party:12345678901234567>']) {
    assert.equal((await create({ options: [offer(red, 'Red', emoji)] })).status, 201, emoji);
  }
  for (const emoji of ['🔴🔵', '1🔴', '©', '®', '™', '🇧', '\u20E3', 'x']) {
    assert.equal((await create({ options: [offer(red, 'Red', emoji)] })).status, 400, emoji);
  }
});

test('S20.4 the dashboard keeps a channel it cannot list while the message is changed', async (t) => {
  const { discord, person, made } = await running(t);
  const room = discord.addChannel('plans');
  await made({ channelId: room.id });
  discord.removeChannel(room);
  const page = await openPage(t, person, '#/servers/100');
  const section = page.one((one) => one.attributes.get('id') === 'selfRoles');
  await section.button('Change').click();
  assert.match(section.text, /A channel you cannot see/);
  assert.equal(section.named('selfRoleChannel').value, room.id);
});

const addReactions = 1n << 6n;
const manageMessages = 1n << 13n;

/** `running`, with what reactions need: adding its own, and taking other people's off. */
async function reacting(t: TestContext) {
  const bot = await running(t);
  const { discord, held } = bot;
  discord.rolePermissions.set(botRole, manageRoles | addReactions | manageMessages);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(botRole, 'Bot', 10) });
  const options = [offer(red, 'Red', '🔴'), offer(blue, 'Blue', '<:blue:900000000000000001>')];
  const posted = (changes: Record<string, unknown> = {}) => bot.made({ style: 'reactions', options, ...changes });
  const react = (view: View, emoji: string, on = true, user = discord.member) => discord.react(user, view.messageId as Snowflake, emoji, on);
  const holds = (...roles: Snowflake[]) => until(`the member to have ${roles.join()}`, () => held().join() === roles.join());
  const own = (view: View) => discord.reactionsOn(view.messageId as Snowflake).map(([emoji]) => emoji);
  const blueEmoji = '<:blue:900000000000000001>';
  return { ...bot, options, posted, react, holds, own, blueEmoji };
}

test('S21.1 adding the reaction gives the role and removing it takes the role away', async (t) => {
  const { discord, posted, shown, react, holds, own, blueEmoji } = await reacting(t);
  discord.memberRoles.set(discord.member, [high]);
  const view = await posted();
  assert.equal(shown(view.messageId)?.content, `Pick a colour\n\n🔴 Red\n${blueEmoji} Blue`);
  assert.deepEqual(shown(view.messageId)?.components ?? [], []);
  assert.deepEqual(own(view), ['🔴', 'blue:900000000000000001']);

  react(view, '🔴');
  await holds(red, high);
  react(view, blueEmoji);
  await holds(red, blue, high);
  react(view, '🔴', false);
  await holds(blue, high);
});

test('S21.1 with one pick only, a new reaction removes the earlier one and its role', async (t) => {
  const { discord, posted, react, holds, blueEmoji } = await reacting(t);
  const view = await posted({ onePick: true });
  react(view, '🔴');
  await holds(red);
  react(view, blueEmoji);
  await holds(blue);
  await until('the earlier reaction to be gone', () => discord.reactionsOn(view.messageId as Snowflake)[0]?.[1].join() === discord.botId);
  assert.deepEqual(discord.reactionsOn(view.messageId as Snowflake)[1]?.[1], [discord.botId, discord.member].sort());
  // The removal the bot made is told back to it, and takes nothing more.
  react(view, blueEmoji, false);
  await holds();
});

test('S21.2 a reaction that is not an option changes no role, and a 21st option is refused', async (t) => {
  const { discord, posted, create, list, react, holds } = await reacting(t);
  const view = await posted({ options: [offer(red, 'Red', '🔴')] });
  discord.memberRoles.set(discord.member, [high]);
  react(view, '🔵');
  react(view, '<:red:900000000000000002>');
  // Looked at after the two above, one after the other.
  react(view, '🔴');
  await holds(red, high);
  assert.equal(discord.requests.filter((one) => one.path.includes(`/members/${discord.member}/roles/`)).length, 1);

  const many = Array.from({ length: 21 }, (_, i) => offer(`${830 + i}` as Snowflake, `Role ${i}`, `<:e${i}:9000000000000001${String(i).padStart(2, '0')}>`));
  const refused = await create({ style: 'reactions', options: many });
  assert.equal(refused.status, 400, refused.text);
  assert.match(refused.text, /at most 20/);
  assert.equal((await list()).length, 1);
});

test('S21.2 each option needs an emoji of its own, and the whole message must fit', async (t) => {
  const { create } = await reacting(t);
  const refused = async (options: Option[], why: RegExp, text = 'Pick') => {
    const answer = await create({ style: 'reactions', options, text });
    assert.equal(answer.status, 400, answer.text);
    assert.match(answer.text, why);
  };
  await refused([offer(red, 'Red')], /emoji/);
  await refused([offer(red, 'Red', '❤'), offer(blue, 'Blue', '❤️')], /same emoji/);
  await refused([offer(red, 'Red', '<:aa:900000000000000001>'), offer(blue, 'Blue', '<:bb:900000000000000001>')], /same emoji/);
  const long = Array.from({ length: 5 }, (_, i) => offer(`${830 + i}` as Snowflake, 'r'.repeat(80), `<:abcdefghijklmnopqrstuvwxyz012345:90000000000000000${i}>`));
  await refused(long, /together/, 't'.repeat(1500));
});

test('a message that cannot be given its reactions is not left half made', async (t) => {
  const { discord, create, list, options } = await reacting(t);
  discord.rolePermissions.set(botRole, manageRoles);
  const before = discord.messages.length;
  const answer = await create({ style: 'reactions', options });
  assert.equal(answer.status, 502, answer.text);
  assert.match(answer.text, /Add Reactions/);
  assert.equal(discord.messages.length, before);
  assert.deepEqual(await list(), []);
});

test('changing the options changes the bot\'s own reactions', async (t) => {
  const { posted, update, shown, own, options } = await reacting(t);
  const view = await posted();
  const changed = await update(view.id, { style: 'reactions', options: [options[0], offer(blue, 'Blue', '🔵')] });
  assert.equal(changed.status, 200, changed.text);
  assert.equal(shown(view.messageId)?.content, 'Pick a colour\n\n🔴 Red\n🔵 Blue');
  assert.deepEqual(own(view), ['🔴', '🔵']);
});

test('S21.3 a message deleted by hand is shown as missing, and posting again restores it', async (t) => {
  const { discord, person, posted, list, shown, react, holds, own } = await reacting(t);
  const view = await posted();
  const again = () => person.open(`/api/servers/${discord.guildId}/self-roles/${view.id}/repost`, { method: 'POST', headers: { origin: 'http://localhost:8080' } });
  // One that is there is left alone.
  assert.equal((await (await again()).json()).messageId, view.messageId);

  discord.messages.splice(discord.messages.findIndex((one) => one.id === view.messageId), 1);
  discord.dispatch('MESSAGE_DELETE', { id: view.messageId, channel_id: discord.channelId, guild_id: discord.guildId });
  await until('the message to be missing', async () => (await list())[0]?.missing);
  const answer = await again();
  assert.equal(answer.status, 200, answer.text);
  const back: View = await answer.json();
  assert.notEqual(back.messageId, view.messageId);
  assert.deepEqual([back.missing, back.text, back.style, back.options], [false, view.text, view.style, view.options]);
  assert.equal(shown(back.messageId)?.content.startsWith('Pick a colour'), true);
  assert.deepEqual(own(back), ['🔴', 'blue:900000000000000001']);
  react(back, '🔴');
  await holds(red);
});

test('S21.3 a clear leaves it missing too, and the page offers to post it again', async (t) => {
  const { discord, person, posted, list, clear } = await reacting(t);
  const view = await posted();
  await clear();
  discord.dispatch('MESSAGE_DELETE_BULK', { ids: [view.messageId], channel_id: discord.channelId, guild_id: discord.guildId });
  await until('the mark', async () => (await list())[0]?.missing);
  const page = await openPage(t, person, '#/servers/100');
  const section = page.one((one) => one.attributes.get('id') === 'selfRoles');
  await section.button('Post again').click();
  assert.match(section.text, /Posted again\./);
  assert.doesNotMatch(section.text, /the message is gone/);
  assert.equal(discord.messages.length, 1);
});

test('S21.4 recreating its channel marks it missing and moves it, and posting again puts it there', async (t) => {
  const bot = await recreating(t);
  const { discord, person, room, replace, list, made } = bot;
  discord.rolePermissions.set(botRole, manageRoles | addReactions);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(botRole, 'Bot', 10) });
  const view = await made({ channelId: room.id, style: 'reactions', options: [offer(red, 'Red', '🔴')] });
  const next = await replace();
  await until('the move', async () => (await list())[0]?.channelId === next);
  assert.equal((await list())[0]?.missing, true);
  const answer = await person.open(`/api/servers/${discord.guildId}/self-roles/${view.id}/repost`, { method: 'POST', headers: { origin: 'http://localhost:8080' } });
  assert.equal(answer.status, 200, answer.text);
  const back: View = await answer.json();
  assert.deepEqual([back.channelId, back.missing], [next, false]);
  const there = discord.others.find((one) => one.id === next)!.messages.find((one) => one.id === back.messageId)!;
  assert.equal(there.content, 'Pick a colour\n\n🔴 Red');
  assert.deepEqual([...there.reactions!.keys()], ['🔴']);
});

test('S21.2 an emoji can be changed on a message that holds 20, members’ reactions and all', async (t) => {
  const { posted, react, holds, own, update, addRole } = await reacting(t);
  const options = Array.from({ length: 20 }, (_, i) => offer(`${830 + i}` as Snowflake, `Colour ${i}`, `<:e${i}x:${900000000000000100n + BigInt(i)}>`));
  for (const [i, option] of options.entries()) addRole(option.roleId, `Colour ${i}`, 1);
  const view = await posted({ options, onePick: false });
  react(view, options[0]!.emoji!);
  await holds(options[0]!.roleId);
  const changed = [offer(options[0]!.roleId, 'Colour 0', '🟢'), ...options.slice(1)];
  const answer = await update(view.id, { style: 'reactions', onePick: false, options: changed });
  assert.equal(answer.status, 200, answer.text);
  assert.equal(own(view).length, 20);
  assert(own(view).includes('🟢'));
});

test('S21.1 one pick is refused without Manage Messages, and once it is taken away nothing is asked that would be refused', async (t) => {
  const { discord, create, posted, react, holds, own, blueEmoji, options } = await reacting(t);
  const view = await posted({ onePick: true });
  react(view, '🔴');
  await holds(red);
  discord.rolePermissions.set(botRole, manageRoles | addReactions);
  discord.memberRoles.set(discord.botId, [botRole]);
  discord.updateMember(discord.botId);
  discord.dispatch('GUILD_ROLE_UPDATE', { guild_id: discord.guildId, role: discord.role(botRole, 'Bot', 10) });
  const before = discord.requests.length;
  react(view, blueEmoji);
  await holds(blue);
  assert.deepEqual(discord.requests.slice(before).filter((r) => r.path.includes('/reactions/')), []);
  assert.equal(own(view).length, 2);
  const refused = await create({ style: 'reactions', options, text: 'Pick', onePick: true });
  assert.equal(refused.status, 400, refused.text);
  assert.match(refused.text, /Manage Messages/);
});

test('a choice that fails leaves no trace of a member who deleted their data meanwhile', async (t) => {
  const bot = await running(t);
  const { discord } = bot;
  const view = await bot.made();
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
  const chosen = discord.choose(discord.member, view.messageId as Snowflake, `selfrole:${red}`);
  await until('the role to be asked for', () => held > 0);
  const { token, reply } = await bot.ask(discord.member, 'my-data delete');
  const deleted = discord.press(discord.member, reply.buttons.find((one) => one.id === 'mydata:delete')!.id, token);
  await new Promise((done) => setTimeout(done, 300));
  release();
  await until('the choice to be answered', () => bot.text(chosen));
  await until('the deletion', () => discord.replies.get(deleted)?.some((one) => /is deleted/.test(one.text)));
  const db = new DatabaseSync(join(bot.folder.path, 'bot.sqlite'));
  const entries = db.prepare("SELECT kind, details FROM log_entry WHERE kind = 'problem'").all();
  db.close();
  assert.equal(entries.length, 1);
  assert.doesNotMatch(String(entries[0]!.details), new RegExp(discord.member));
});
