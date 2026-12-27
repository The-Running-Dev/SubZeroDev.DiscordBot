import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { begin, goodSettings, until } from '../testing/bot.ts';

const quick = { saving: 20, firstRetry: 10, longestRetry: 100, privateProgress: 0, publicProgress: 0 };
const isBulk = (r: { path: string }) => r.path.endsWith('/bulk-delete');
const isPosted = (r: { method: string; path: string }) => r.method === 'POST' && r.path === '/channels/200/messages';
/** Keeps others from writing to the database until `release` is called. */
function holdDatabase(folder: string): { release: () => void } {
  const db = new DatabaseSync(join(folder, 'bot.sqlite'));
  db.exec('BEGIN IMMEDIATE');
  return { release: () => { db.exec('ROLLBACK'); db.close(); } };
}

test('S2.1: killed while clearing 1,000 messages, the bot finishes after a restart and says "at least"', async (t) => {
  const { discord, folder, ask, stop, start, text } = await begin(t);
  discord.post(1000);
  await stop();
  const program = `import { startBot } from './src/app/index.ts'; await startBot(${JSON.stringify(goodSettings(discord, folder.path))}, () => {}, ${JSON.stringify({ api: discord.api })});`;
  discord.requests.length = 0;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program], { stdio: 'inherit' });
  folder.closeFirst(() => void child.kill('SIGKILL'));
  const gone = new Promise((resolve) => child.once('exit', resolve));
  await until('the program', () => discord.requests.some((r) => r.method === 'PUT'), 20_000);

  let kept: string[] = [];
  discord.intercept = async () => {
    if (discord.requests.filter(isBulk).length < 4 || child.killed) return null;
    // The fourth page is deleted, but the program dies before it hears so.
    kept = discord.post(2);
    child.kill('SIGKILL');
    await gone;
    return null;
  };
  const { token, confirm } = await ask();
  discord.press(discord.moderator, confirm, token);
  await gone;
  discord.intercept = () => null;
  await until('the fourth page', () => discord.messages.length === 602);

  await start();
  await until('the end', () => discord.messages.length === 2);
  assert.deepEqual(discord.messages.map((m) => m.id), kept);
  await until('the report', async () => /Deleted at least 900 messages from <#200>\. The channel is clean\.$/.test((await ask(discord.moderator, 'clears')).reply.text));
  assert.match(text(token) ?? '', /^Clearing/);
});

test('S2.2: /clears shows the running clear, and after Cancel at most one more delete request is sent', async (t) => {
  const { discord, logged, ask, confirmed, text } = await begin(t, quick);
  discord.post(300, { daysOld: 20 });
  discord.intercept = async (r) => {
    if (r.method === 'DELETE') await wait(15);
    return null;
  };
  await confirmed();
  await until('some deletions', () => discord.deletes().length > 5);
  const listed = await ask(discord.moderator, 'clears');
  assert.match(listed.reply.text, /Clearing <#200>: \d+ messages deleted so far\./);
  assert.ok(listed.reply.private);
  const button = listed.reply.buttons.find((b) => b.label === 'Cancel 1')?.id ?? '';

  discord.press(discord.member, button, listed.token);
  await until('the refusal', () => text(listed.token, 1));
  assert.match(text(listed.token, 1) ?? '', /cannot find this clear/);

  discord.press(discord.moderator, button, listed.token);
  await until('the cancelling', () => logged.some((line) => line.includes('clear.cancelRequested')), 5000);
  const sent = discord.deletes().length;
  await until('the list', () => /Deleted \d+ messages from <#200>\. Cancelled before the end\./.test(text(listed.token) ?? ''));
  await wait(200);
  assert.ok(discord.deletes().length <= sent + 1, `${discord.deletes().length - sent} more were sent`);
  assert.ok(discord.messages.length > 200);

  discord.press(discord.moderator, button, listed.token);
  await wait(100);
  assert.match(text(listed.token) ?? '', /Cancelled before the end/);
});

test('S2.2: a cancelled clear stays cancelled when the bot stops before its end was saved', async (t) => {
  const { discord, folder, ask, confirmed, stop, start } = await begin(t, quick);
  discord.post(5, { daysOld: 20 });
  discord.intercept = (r) => (r.method === 'DELETE' ? { status: 502 } : null);
  await confirmed();
  await until('the first delete', () => discord.deletes().length > 0);
  await stop();
  const db = new DatabaseSync(join(folder.path, 'bot.sqlite'));
  db.exec('UPDATE clear SET cancel_requested_at = 1');
  db.close();
  discord.intercept = () => null;
  await start();
  await until('the end', async () => (await ask(discord.moderator, 'clears')).reply.text.includes('Cancelled before the end.'));
  assert.deepEqual(discord.deletes(), []);
});

test('S2.3: progress moves from the private reply to one ordinary message, which goes after a clean finish', async (t) => {
  const { discord, confirmed, text } = await begin(t, quick);
  discord.post(100, { daysOld: 20 });
  discord.intercept = async (r) => {
    if (r.method === 'DELETE') await wait(5);
    return null;
  };
  const token = await confirmed();
  await until('private progress', () => /^Clearing <#200>: \d+ messages? deleted so far/.test(text(token) ?? ''));
  assert.ok(!discord.requests.some(isPosted));
  discord.expired.add(token);
  // The button's own token is the one that counts for edits.
  for (const other of discord.replies.keys()) discord.expired.add(other);
  const shown = await until('the ordinary message', () => discord.messages.find((m) => m.content.startsWith('Clearing: ')));
  const first = shown.content;
  await until('newer counts', () => shown.content !== first);
  await until('the end', () => discord.messages.length === 0);
  const posts = discord.requests.filter(isPosted);
  assert.equal(posts.length, 1);
  for (const { body } of [...posts, ...discord.requests.filter((r) => r.method === 'PATCH' && r.path.startsWith('/channels/'))]) {
    const { content, allowed_mentions } = body as { content: string; allowed_mentions: unknown };
    assert.match(content, /^Clearing: [\d,]+ messages? deleted so far\.$/);
    assert.deepEqual(allowed_mentions, { parse: [] });
  }
});

test('S2.3: after a restart the same message carries on, and it stays with the result when something is left', async (t) => {
  const { discord, confirmed, stop, start } = await begin(t, quick);
  discord.post(1, { type: 1, daysOld: 30 });
  discord.post(60, { daysOld: 20 });
  discord.intercept = async (r) => {
    if (r.method === 'DELETE') await wait(5);
    return r.path.startsWith('/webhooks/') && (r.body as { content: string }).content.startsWith('Clearing') ? { status: 401, body: { code: 50027, message: 'Invalid Webhook Token' } } : null;
  };
  await confirmed();
  const shown = await until('the ordinary message', () => discord.messages.find((m) => m.content.startsWith('Clearing: ')));
  await stop();
  await start();
  await until('the result', () => /^Clearing has ended: at least \d+ messages deleted, 1 could not be deleted\. Use \/clears for details\.$/.test(shown.content));
  assert.ok(!discord.requests.some(isPosted));
  assert.equal(discord.messages.length, 2);
});

test('S2.4: at the first "forbidden", nothing more is sent and the report names the missing permission', async (t) => {
  const { discord, clear } = await begin(t, quick);
  discord.post(3, { daysOld: 20 });
  discord.intercept = (r) => {
    if (r.method !== 'DELETE') return null;
    discord.dispatch('GUILD_MEMBER_UPDATE', { guild_id: discord.guildId, user: { id: discord.botId }, roles: [] });
    return wait(50).then(() => ({ status: 403, body: { code: 50013, message: 'missing' } }));
  };
  assert.equal(await clear(), 'Deleted 0 messages from <#200>. Stopped: I no longer have **Manage Messages** there.');
  assert.deepEqual(discord.deleteSizes(), [1]);
  assert.equal(discord.requests.filter((r) => r.path.startsWith('/channels/200/messages')).at(-1)?.method, 'DELETE');
});

test('S2.6: a second /clear in the same channel is refused and points to the running one', async (t) => {
  const { discord, ask, report } = await begin(t, quick);
  discord.post(3, { daysOld: 20 });
  const [first, second] = [await ask(), await ask()];
  let away = true;
  discord.intercept = (r) => (away && r.method === 'DELETE' ? { status: 502 } : null);
  discord.press(discord.moderator, first.confirm, first.token);
  await until('the first delete', () => discord.deletes().length > 0);
  const refusal = 'This channel is already being cleared. Use `/clears` to see how far it is, or to stop it.';
  assert.equal((await ask()).reply.text, refusal);
  discord.press(discord.moderator, second.confirm, second.token);
  await until('the refusal', () => discord.replies.get(second.token)?.[0]?.text === refusal);
  away = false;
  await report(first.token);
});

test('S2.7: when Discord gives no answer for a while, the clear completes by itself afterwards', async (t) => {
  const { discord, logged, confirmed } = await begin(t, quick);
  discord.post(500);
  let left = true;
  discord.intercept = (r) => {
    if (isBulk(r) && left && discord.requests.filter(isBulk).length === 2) {
      left = false;
      discord.offline = true;
    }
    return null;
  };
  const token = await confirmed();
  await until('waiting', () => logged.filter((line) => line.includes('clear.waiting')).length >= 2, 20_000);
  discord.offline = false;
  await until('the end', () => /The channel is clean\.$/.test(discord.replies.get(token)?.[0]?.text ?? ''), 20_000);
  assert.equal(discord.messages.length, 0);
});

test('S2.8: when the database cannot be written, /clear says nothing was done and deletes nothing', async (t) => {
  const { discord, folder, ask, clear, text } = await begin(t, quick);
  discord.post(3);
  const before = await ask();
  const held = holdDatabase(folder.path);
  assert.match((await ask()).reply.text, /^I cannot save anything right now, so nothing was done/);
  discord.press(discord.moderator, before.confirm, before.token);
  await until('the refusal', () => text(before.token)?.startsWith('I cannot save anything right now, so nothing was done'));
  held.release();
  assert.deepEqual(discord.deletes(), []);
  assert.match(await clear(), /^Deleted 3 messages/);
});

test('S2.8: a running clear pauses while it cannot save, and goes on afterwards', async (t) => {
  const { discord, folder, logged, confirmed, report } = await begin(t, quick);
  discord.post(500);
  let held: ReturnType<typeof holdDatabase> | undefined;
  discord.intercept = (r) => {
    if (isBulk(r) && discord.deletes().length === 2) held = holdDatabase(folder.path);
    return null;
  };
  const token = await confirmed();
  await until('the pause', () => logged.filter((line) => line.includes('clear.cannotSave')).length >= 3);
  assert.deepEqual(discord.deleteSizes(), [100, 100]);
  held?.release();
  assert.equal(await report(token), 'Deleted 500 messages from <#200>. The channel is clean.');
});

test('S2.9: the same Confirm press delivered twice starts one clear', async (t) => {
  const { discord, ask, report } = await begin(t, quick);
  discord.post(3);
  const { token, confirm } = await ask();
  discord.press(discord.moderator, confirm, token);
  discord.repeatInteraction();
  await report(token);
  await wait(100);
  assert.deepEqual(discord.deleteSizes(), [3]);
  assert.equal(discord.replies.get(token)?.length, 1, 'the repeat was answered');
  assert.equal(discord.requests.filter((r) => r.path.startsWith('/interactions/')).length, 2);
});

test('S2.9: a dropped connection that resumes loses no event and repeats none', async (t) => {
  const { discord, logged, ask } = await begin(t, quick);
  await ask();
  discord.repeatedOnResume = 2;
  discord.drop();
  const missed = discord.command(discord.moderator);
  await until('the answer', () => discord.replies.get(missed)?.[0], 10_000);
  await until('the resuming', () => logged.some((line) => line.includes('discord.resumed')));
  await wait(100);
  assert.equal(discord.requests.filter((r) => r.path.startsWith('/interactions/')).length, 2);
  assert.equal(discord.requests.filter((r) => r.method === 'PUT').length, 1);
});

test('a bot stopped while its connection is being replaced does not connect again', async (t) => {
  const { discord, stop } = await begin(t, quick);
  discord.drop();
  await wait(50);
  await stop();
  await wait(1000);
  assert.equal(discord.connections, 1);
});

for (const [kind, daysOld] of [['single', 20], ['bulk', 0]] as const) {
  test(`S2.2: a ${kind} delete that Discord fails is sent at most once more after Cancel`, async (t) => {
    const { discord, logged, ask, confirmed, text } = await begin(t, quick);
    discord.post(5, { daysOld });
    discord.intercept = (r) => (r.method === 'DELETE' || isBulk(r) ? { status: 502 } : null);
    await confirmed();
    await until('the first delete', () => discord.deletes().length > 0);
    const listed = await ask(discord.moderator, 'clears');
    discord.press(discord.moderator, listed.reply.buttons[0]?.id ?? '', listed.token);
    await until('the cancelling', () => logged.some((line) => line.includes('clear.cancelRequested')));
    const sent = discord.deletes().length;
    await wait(1700);
    assert.ok(discord.deletes().length <= sent + 1, `${discord.deletes().length - sent} more were sent`);
    assert.match(text(listed.token) ?? '', /Cancelled before the end\./);
  });
}

/** Refuses edits to the private reply, as Discord does after 15 minutes. */
const replyExpired = (r: { path: string; body: unknown }) =>
  r.path.startsWith('/webhooks/') && /"content":"(Clearing|Deleted)/.test(JSON.stringify(r.body)) ? { status: 401, body: { code: 50027, message: 'expired' } } : null;

test('S2.3: a progress message being posted while the bot stops is still removed after the clean finish', async (t) => {
  const { discord, confirmed, stop, start } = await begin(t, quick);
  discord.post(60, { daysOld: 20 });
  const held = Promise.withResolvers<void>();
  let posting = false;
  discord.intercept = async (r) => {
    if (isPosted(r) && !posting) {
      posting = true;
      await held.promise;
    }
    if (r.method === 'DELETE') await wait(5);
    return replyExpired(r);
  };
  await confirmed();
  await until('the post', () => posting);
  const stopping = stop();
  await wait(100);
  held.resolve();
  await stopping;
  await start();
  await until('an empty channel', () => discord.messages.length === 0, 10_000);
});

test('S2.4: after "forbidden" the progress message in the channel is not touched either', async (t) => {
  const { discord, confirmed, logged, stop, start } = await begin(t, quick);
  discord.post(30, { daysOld: 20 });
  let refusedAt = 0;
  discord.intercept = async (r) => {
    if (r.method === 'DELETE') {
      await wait(10);
      if (discord.deletes().length >= 10) {
        refusedAt ||= discord.requests.length;
        return { status: 403, body: { code: 50001, message: 'missing access' } };
      }
    }
    return replyExpired(r);
  };
  await confirmed();
  await until('the end', () => logged.some((line) => line.includes('clear.ended')));
  await wait(200);
  assert.ok(discord.requests.some(isPosted));
  const later = () => discord.requests.slice(refusedAt).filter((r) => r.path.startsWith('/channels/')).map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(later(), []);
  await stop();
  await start();
  refusedAt = 0;
  await wait(200);
  assert.deepEqual(later(), []);
});

test('S2.4: progress on its way to the private reply does not move to the channel after "forbidden"', async (t) => {
  const { discord, confirmed, logged } = await begin(t, quick);
  discord.post(30, { daysOld: 20 });
  const held = Promise.withResolvers<void>();
  let deleting = false;
  let editing = false;
  discord.intercept = async (r) => {
    if (r.method === 'DELETE') {
      if (editing) return { status: 403, body: { code: 50001, message: 'missing access' } };
      deleting = true;
    }
    const expired = deleting ? replyExpired(r) : null;
    if (expired && !editing) {
      editing = true;
      await held.promise;
    }
    return expired;
  };
  await confirmed();
  await until('the end', () => logged.some((line) => line.includes('clear.ended')));
  held.resolve();
  await until('the report', () => logged.some((line) => line.includes('clear.reportNotPrivate')));
  await wait(200);
  assert.deepEqual(discord.requests.filter(isPosted), []);
});

test('S2.3: the bot stops without waiting for a progress edit that Discord holds up', async (t) => {
  const { discord, confirmed, stop } = await begin(t, quick);
  discord.post(60, { daysOld: 20 });
  const held = Promise.withResolvers<void>();
  let editing = false;
  discord.intercept = async (r) => {
    if (r.method === 'PATCH' && r.path.startsWith('/channels/')) {
      editing = true;
      await held.promise;
    }
    if (r.method === 'DELETE') await wait(5);
    return replyExpired(r);
  };
  await confirmed();
  await until('the edit', () => editing);
  const stopping = stop();
  const stopped = await Promise.race([stopping.then(() => true), wait(2000, false)]);
  held.resolve();
  await stopping;
  assert.ok(stopped, 'the bot was still stopping after 2 s');
});
