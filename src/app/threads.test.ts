import assert from 'node:assert/strict';
import { test } from 'node:test';
import { begin, program, until } from '../testing/bot.ts';
import type { FakeThread } from '../testing/discord.ts';

const quick = { saving: 20, firstRetry: 10, longestRetry: 100, privateProgress: 0, publicProgress: 0 };
const ids = (thread: FakeThread) => thread.messages.map((m) => m.id);
const keep = { 'keep-pinned': true };
const patches = (requests: { method: string; path: string; body: unknown }[], thread: FakeThread) =>
  requests.filter((r) => r.method === 'PATCH' && r.path === `/channels/${thread.id}`).map((r) => (r.body as { archived: boolean }).archived);

test('S4.1: a full clear deletes active, archived and private archived threads', async (t) => {
  const { discord, ask, report, logged } = await begin(t, quick);
  const [first] = discord.post(5, { daysOld: 1 });
  discord.thread({ daysOld: 1, replies: 3, from: first });
  discord.thread({ daysOld: 20, replies: 3 });
  discord.threadsPerPage = 5;
  for (let i = 0; i < 12; i++) discord.thread({ daysOld: 30 + i, replies: 1, archived: true });
  discord.thread({ daysOld: 3, replies: 2, archived: true, private: true });
  discord.thread({ daysOld: 4, replies: 2, archived: true, locked: true });
  const elsewhere = discord.thread({ daysOld: 2, replies: 2, parentId: '299' as FakeThread['id'] });

  const { reply, token, confirm } = await ask();
  assert.match(reply.text, /Threads are deleted too\./);
  assert.match(await report(discord.press(discord.moderator, confirm, token)), /^Deleted 5 messages and 16 threads from <#200>\. The channel is clean\.$/);
  assert.deepEqual(discord.threads, [elsewhere]);
  assert.equal(discord.messages.length, 0);
  assert.ok(!logged.join().includes('Secret Thread'));
});

test('S4.1: a thread that is opened while the threads are being listed is deleted too', async (t) => {
  const { discord, clear } = await begin(t, quick);
  const thread = discord.thread({ daysOld: 20, replies: 2, archived: true });
  discord.intercept = (r) => {
    if (r.path.includes('/archived/public')) thread.archived = false;
    return null;
  };
  await clear();
  assert.deepEqual(discord.threads, []);
});

test('S4.2: a thread started after Confirm from an older message stays', async (t) => {
  const { discord, clear } = await begin(t, quick);
  const [first] = discord.post(3, { daysOld: 1 });
  let made: FakeThread | undefined;
  discord.intercept = (r) => {
    if (!made && r.path.includes('/threads/')) {
      made = discord.thread({ from: first });
      // Nothing about its messages gives away that it is new.
      made.newest = null;
    }
    return null;
  };
  await clear();
  assert.ok(made);
  assert.deepEqual(discord.threads, [made]);
});

test('S4.2: a thread with a newer reply stays with only that reply, and counts as kept', async (t) => {
  const { discord, ask, report } = await begin(t, quick);
  const [first] = discord.post(3, { daysOld: 1 });
  const talk = discord.thread({ daysOld: 1, replies: 150, from: first });
  const quiet = discord.thread({ daysOld: 2, replies: 2 });
  let newer: string[] = [];
  let made: FakeThread | undefined;
  discord.intercept = (r) => {
    // The threads are being listed, so the clear was confirmed before this.
    if (newer.length === 0 && r.path.includes('/threads/')) {
      newer = discord.post(1, { to: talk });
      made = discord.thread({ replies: 1 });
    }
    return null;
  };
  const { token, confirm } = await ask();
  const said = await report(discord.press(discord.moderator, confirm, token));
  assert.equal(said, 'Deleted 153 messages and 1 thread from <#200>. 1 thread kept, for something newer.');
  assert.deepEqual(ids(talk).slice(-1), newer);
  assert.deepEqual(talk.messages.map((m) => m.type), [21, 0]);
  assert.ok(!discord.threads.includes(quiet));
  assert.ok(made && discord.threads.includes(made) && made.messages.length === 1);
});

test('S4.2: a reply that comes just before its thread is deleted keeps the thread', async (t) => {
  const { discord, clear } = await begin(t, quick);
  const talk = discord.thread({ daysOld: 1, replies: 2 });
  let newer: string[] = [];
  discord.intercept = (r) => {
    if (newer.length === 0 && r.method === 'GET' && r.path === `/channels/${talk.id}`) newer = discord.post(1, { to: talk });
    return null;
  };
  await clear();
  assert.deepEqual(discord.threads, [talk]);
  assert.deepEqual(ids(talk), newer);
});

test('S4.3: with keep-pinned, pinned messages stay, and a thread with a pin stays with only that', async (t) => {
  const { discord, ask, report } = await begin(t, quick);
  discord.post(3, { daysOld: 1 });
  const pins = [...discord.post(1, { daysOld: 20, pinned: true }), ...discord.post(1, { pinned: true })];
  discord.post(3, { daysOld: 20 });
  const held = discord.thread({ daysOld: 5, replies: 4 });
  const pin = discord.post(1, { daysOld: 5, pinned: true, to: held });
  discord.thread({ daysOld: 5, replies: 4 });

  const { reply, token, confirm } = await ask(discord.moderator, 'clear', keep);
  assert.match(reply.text, /except pinned ones/);
  const said = await report(discord.press(discord.moderator, confirm, token));
  assert.equal(said, 'Deleted 10 messages and 1 thread from <#200>. 1 thread kept, for something newer or pinned. Pinned messages were left alone.');
  assert.deepEqual(discord.messages.map((m) => m.id), pins);
  assert.deepEqual(discord.threads, [held]);
  assert.deepEqual(ids(held), pin);
});

test('S4.3: a message that is pinned while older ones are being deleted stays', async (t) => {
  const { discord, ask, report } = await begin(t, { ...quick, pinsTrusted: 0 });
  discord.post(5, { daysOld: 20 });
  const [oldest] = discord.messages;
  assert.ok(oldest);
  discord.intercept = (r) => {
    if (r.method === 'DELETE') oldest.pinned = true;
    return null;
  };
  const { token, confirm } = await ask(discord.moderator, 'clear', keep);
  assert.match(await report(discord.press(discord.moderator, confirm, token)), /^Deleted 4 messages /);
  assert.deepEqual(discord.messages, [oldest]);
});

test('S4.3: without keep-pinned, pinned messages and threads with a pin are deleted', async (t) => {
  const { discord, clear } = await begin(t, quick);
  discord.post(2, { pinned: true });
  discord.post(1, { daysOld: 5, pinned: true, to: discord.thread({ daysOld: 5 }) });
  assert.match(await clear(), /^Deleted 2 messages and 1 thread from <#200>\. The channel is clean\.$/);
  assert.equal(discord.messages.length + discord.threads.length, 0);
});

test('S4.3: a bot that lost Read Message History does not take a thread for one without pins', async (t) => {
  const { discord, ask, report } = await begin(t, quick);
  const held = discord.thread({ daysOld: 5, replies: 1 });
  discord.post(1, { daysOld: 5, pinned: true, to: held });
  const { token, confirm } = await ask(discord.moderator, 'clear', keep);
  discord.intercept = (r) => {
    if (r.path.includes('/threads/')) discord.overwrites = [{ id: discord.guildId, type: 0, allow: '0', deny: String(1n << 16n) }];
    return null;
  };
  assert.match(await report(discord.press(discord.moderator, confirm, token)), /Stopped: I no longer have .*\*\*Read Message History\*\* there\./);
  assert.deepEqual(discord.threads, [held]);
  assert.equal(held.messages.length, 2);
});

test('S4.4: a thread that was archived and is kept is archived afterwards', async (t) => {
  const { discord, clear } = await begin(t, quick);
  const threads = [false, true].map((locked) => {
    const thread = discord.thread({ daysOld: 5, replies: 3, archived: true, locked });
    discord.post(1, { daysOld: 5, pinned: true, to: thread });
    return thread;
  });
  await clear(discord.moderator, keep);
  for (const thread of threads) {
    assert.ok(thread.archived, `locked: ${thread.locked}`);
    assert.equal(thread.messages.length, 1);
  }
  // Discord deletes in an archived thread that is not locked, so that one is never opened.
  assert.deepEqual(threads.map((thread) => patches(discord.requests, thread)), [[], [false, true]]);
});

test('S4.4: a locked thread is archived again when the clear is cancelled inside it', async (t) => {
  const { discord, ask, report } = await begin(t, quick);
  const thread = discord.thread({ daysOld: 20, replies: 60, archived: true, locked: true });
  discord.post(1, { daysOld: 20, pinned: true, to: thread });
  const { token, confirm } = await ask(discord.moderator, 'clear', keep);
  const running = discord.press(discord.moderator, confirm, token);
  await until('some deletions', () => discord.deletes().length > 3);
  assert.equal(thread.archived, false);
  const listed = await ask(discord.moderator, 'clears');
  discord.press(discord.moderator, listed.reply.buttons.find((b) => b.label === 'Cancel 1')?.id ?? '', listed.token);
  assert.match(await report(running), /Cancelled before the end\./);
  assert.ok(thread.archived);
  assert.ok(thread.messages.length > 1);
});

test('S4.4: a cancelled clear archives its locked thread again once Discord answers', async (t) => {
  const { discord, ask, report } = await begin(t, quick);
  const thread = discord.thread({ daysOld: 20, replies: 60, archived: true, locked: true });
  discord.post(1, { daysOld: 20, pinned: true, to: thread });
  let refusals = 0;
  discord.intercept = (r) => {
    if (r.method !== 'PATCH' || !(r.body as { archived?: boolean }).archived || refusals === 4) return null;
    refusals += 1;
    return { status: 500, body: {} };
  };
  const { token, confirm } = await ask(discord.moderator, 'clear', keep);
  const running = discord.press(discord.moderator, confirm, token);
  await until('some deletions', () => discord.deletes().length > 3);
  const listed = await ask(discord.moderator, 'clears');
  discord.press(discord.moderator, listed.reply.buttons.find((b) => b.label === 'Cancel 1')?.id ?? '', listed.token);
  assert.match(await report(running), /Cancelled before the end\./);
  // More than the three tries that every request gets.
  assert.equal(refusals, 4);
  assert.ok(thread.archived);
});

test('S4.4: stopped before a failed clear could archive its locked thread again, the bot does so after the next start', async (t) => {
  const { discord, ask, stop, start } = await begin(t, quick);
  const thread = discord.thread({ daysOld: 20, replies: 5, archived: true, locked: true });
  const pin = discord.post(1, { daysOld: 20, pinned: true, to: thread });
  let refusals = 0;
  discord.intercept = (r) => {
    if (r.method === 'GET' && r.path.startsWith(`/channels/${thread.id}/messages?`)) return { status: 400, body: { code: 50024, message: 'refused' } };
    if (r.method !== 'PATCH' || !(r.body as { archived?: boolean }).archived) return null;
    refusals += 1;
    return { status: 500, body: {} };
  };
  const { token, confirm } = await ask(discord.moderator, 'clear', keep);
  discord.press(discord.moderator, confirm, token);
  await until('a refusal', () => refusals > 0);
  await stop();
  assert.equal(thread.archived, false);
  discord.intercept = () => null;
  await start();
  await until('the thread to be archived', () => thread.archived);
  assert.deepEqual(ids(thread), pin);
});

test('S4.4: a locked thread that Discord archives during the clear is opened, finished and archived again', async (t) => {
  const { discord, ask, report } = await begin(t, quick);
  const thread = discord.thread({ daysOld: 20, replies: 5, locked: true });
  const pin = discord.post(1, { daysOld: 20, pinned: true, to: thread });
  let archived = false;
  discord.intercept = (r) => {
    if (r.method === 'DELETE' && !archived) {
      archived = true;
      thread.archived = true;
    }
    return null;
  };
  const { token, confirm } = await ask(discord.moderator, 'clear', keep);
  assert.match(await report(discord.press(discord.moderator, confirm, token)), /^Deleted 5 messages /);
  assert.deepEqual(ids(thread), pin);
  assert.ok(thread.archived);
});

test('S4.4: nothing more is asked of Discord once it refuses inside a locked thread', async (t) => {
  const { discord, logged, ask, report } = await begin(t, quick);
  const thread = discord.thread({ daysOld: 20, replies: 5, archived: true, locked: true });
  discord.post(1, { daysOld: 20, pinned: true, to: thread });
  let after = 0;
  discord.intercept = (r) => {
    if (after > 0 && r.path.startsWith('/channels/')) after += 1;
    if (r.method !== 'DELETE') return null;
    after = 1;
    return { status: 403, body: { code: 50013, message: 'refused' } };
  };
  const { token, confirm } = await ask(discord.moderator, 'clear', keep);
  assert.match(await report(discord.press(discord.moderator, confirm, token)), /Stopped: I no longer have/);
  assert.equal(after, 1);
  assert.ok(logged.some((line) => line.includes('clear.threadLeftOpen')));
});

test('S4.5: for someone without Manage Threads the preview says threads stay, and they do', async (t) => {
  const { discord, ask, report } = await begin(t, quick);
  discord.post(4);
  const thread = discord.thread({ daysOld: 1, replies: 3 });
  const { reply, token, confirm } = await ask(discord.helper);
  assert.match(reply.text, /Threads stay as they are, because you do not have \*\*Manage Threads\*\*/);
  // Being allowed to in the meantime does not change what the preview said.
  discord.memberRoles.set(discord.helper, [discord.helperRole, discord.moderatorRole]);
  const said = await report(discord.press(discord.helper, confirm, token));
  assert.equal(said, 'Deleted 4 messages from <#200>. Threads were left alone.');
  assert.deepEqual(discord.threads, [thread]);
  assert.equal(thread.messages.length, 3);
});

test('S4.5: a bot without Manage Threads refuses a clear that includes threads', async (t) => {
  const { discord, ask, stop, start } = await begin(t, quick);
  await stop();
  discord.rolePermissions.set(discord.moderatorRole, 1n << 13n);
  discord.rolePermissions.set(discord.helperRole, (1n << 13n) | (1n << 34n));
  await start();
  discord.post(2);
  const { reply } = await ask(discord.helper);
  assert.match(reply.text, /^I need \*\*Manage Threads\*\* in this channel/);
  assert.equal(reply.buttons.length, 0);
});

for (const [type, name] of [[5, 'an announcement channel'], [2, 'the chat of a voice channel']] as const) {
  test(`S4.6: ${name} is emptied`, async (t) => {
    const { discord, ask, report, stop, start } = await begin(t, quick);
    await stop();
    discord.channelType = type;
    await start();
    discord.post(120);
    discord.post(3, { daysOld: 20 });
    if (type === 5) discord.thread({ daysOld: 1, replies: 1 });
    // Announcement channels have no private threads, so what Discord answers here is not to be relied on.
    discord.intercept = (r) => (r.path.includes('/archived/private') ? { status: 400, body: { code: 50024, message: 'refused' } } : null);
    const { reply, token, confirm } = await ask();
    assert.equal(reply.text.includes('hreads'), type === 5);
    const said = await report(discord.press(discord.moderator, confirm, token));
    assert.equal(said, `Deleted 123 messages${type === 5 ? ' and 1 thread' : ''} from <#200>. The channel is clean.`);
    assert.equal(discord.messages.length + discord.threads.length, 0);
  });
}

test('S4.6: without Connect, the chat of a voice channel is refused by name', async (t) => {
  const { discord, ask, stop, start } = await begin(t, quick);
  await stop();
  discord.channelType = 2;
  discord.rolePermissions.set(discord.guildId, (1n << 10n) | (1n << 16n));
  discord.rolePermissions.set(discord.helperRole, (1n << 13n) | (1n << 20n));
  await start();
  assert.match((await ask(discord.helper)).reply.text, /^I need \*\*Connect\*\* in this channel/);
});

test('S4.7: killed while clearing inside a thread, the bot finishes that thread and the channel', async (t) => {
  const { discord, folder, ask, stop, start } = await begin(t);
  discord.post(150, { daysOld: 1 });
  const thread = discord.thread({ daysOld: 2, replies: 450, archived: true, locked: true });
  discord.post(1, { daysOld: 2, pinned: true, to: thread });
  discord.thread({ daysOld: 3, replies: 2 });
  await stop();
  const running = await program(discord, folder);

  const inThread = (r: { path: string }) => r.path === `/channels/${thread.id}/messages/bulk-delete`;
  discord.intercept = async () => {
    if (discord.requests.filter(inThread).length >= 2 && !running.killed()) await running.kill();
    return null;
  };
  const { token, confirm } = await ask(discord.moderator, 'clear', keep);
  discord.press(discord.moderator, confirm, token);
  await running.gone;
  discord.intercept = () => null;
  await until('the second page', () => thread.messages.length < 300);
  assert.ok(thread.messages.length > 100);
  assert.equal(discord.messages.length, 150);

  await start();
  await until('the report', async () => /1 thread kept, for something newer or pinned\. Pinned messages were left alone\.$/.test((await ask(discord.moderator, 'clears')).reply.text));
  assert.deepEqual(thread.messages.map((m) => m.pinned), [true]);
  assert.ok(thread.archived);
  assert.deepEqual(discord.threads, [thread]);
  assert.equal(discord.messages.length, 0);
});
