import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { startBot } from '../app/index.ts';
import type { Settings } from '../app/settings.ts';
import type { Pace } from '../clearing/index.ts';
import type { Log } from '../core/index.ts';
import { dataFolder } from './data-folder.ts';
import { FakeDiscord } from './discord.ts';

/** Looks again every few milliseconds until there is something. */
export async function until<T>(what: string, look: () => T | undefined | false | Promise<T | undefined | false>, limit = 5000): Promise<T> {
  const end = performance.now() + limit;
  while (performance.now() < end) {
    const found = await look();
    if (found !== undefined && found !== false) return found;
    await wait(5);
  }
  throw new Error(`waited too long for ${what}`);
}

/** Settings that work; `port` 0 takes any free one. */
export const goodSettings = (discord: FakeDiscord, dataDirectory: string): Settings => ({
  token: discord.token, clientSecret: 'secret-client-secret', publicUrl: 'http://localhost:8080', dataDirectory, port: 0, sourceUrl: 'https://example.com/source',
});

/** The whole bot, connected to a stand-in for Discord. */
export async function begin(t: TestContext, pace: Partial<Pace> = {}) {
  const discord = new FakeDiscord();
  const folder = dataFolder(t);
  const logged: string[] = [];
  const log: Log = (level, event, fields) => logged.push(JSON.stringify({ level, event, ...fields }));
  await discord.start();
  folder.closeFirst(() => discord.stop());
  const run = async () => {
    const started = await startBot(goodSettings(discord, folder.path), log, { api: discord.api, pace });
    assert.ok(started.ok);
    await until('commands to be registered', () => discord.requests.some((r) => r.method === 'PUT'));
    return started.value;
  };
  let bot: Awaited<ReturnType<typeof run>> | null = await run();
  const stop = async () => {
    await bot?.stop();
    bot = null;
  };
  folder.closeFirst(stop);

  const text = (token: string, at = 0) => discord.replies.get(token)?.[at]?.text;
  /** Uses the command and waits for the answer. */
  const ask = async (user = discord.moderator, command = 'clear') => {
    const token = discord.command(user, command);
    await until('an answer to the command', () => text(token));
    const reply = discord.replies.get(token)?.[0];
    assert.ok(reply);
    return { token, reply, confirm: reply.buttons.find((b) => b.label === 'Confirm')?.id ?? '' };
  };
  const report = (token: string) => until('the report', () => /^Deleted /.test(text(token) ?? '') && text(token), 20_000);
  const clear = async () => {
    const { token, confirm } = await ask();
    return report(discord.press(discord.moderator, confirm, token));
  };
  /** Confirms a clear and answers its token once it runs. */
  const confirmed = async () => {
    const { token, confirm } = await ask();
    discord.press(discord.moderator, confirm, token);
    return token;
  };
  const start = async () => {
    discord.requests.length = 0;
    bot = await run();
  };
  return { discord, folder, logged, text, ask, report, clear, confirmed, stop, start };
}
