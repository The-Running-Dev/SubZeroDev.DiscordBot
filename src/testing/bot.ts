import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { type Special, startBot } from '../app/index.ts';
import type { Settings } from '../app/settings.ts';
import type { Pace } from '../clearing/index.ts';
import type { Log } from '../core/index.ts';
import type { Limits } from '../discord/index.ts';
import { dataFolder } from './data-folder.ts';
import { FakeDiscord, type GivenOptions } from './discord.ts';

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
  token: discord.token, clientSecret: 'secret-client-secret', publicUrl: 'http://localhost:8080', dataDirectory, port: 0, metricsPort: null, sourceUrl: 'https://example.com/source', blockedGuildIds: [],
});

/** The bot as a program of its own, so that it can be killed. Resolves once it has registered its commands. */
export async function program(discord: FakeDiscord, folder: ReturnType<typeof dataFolder>, special: Pick<Special, 'tickEvery'> = {}): Promise<{ killed: () => boolean; kill: () => Promise<void>; gone: Promise<unknown> }> {
  const code = `import { startBot } from './src/app/index.ts'; await startBot(${JSON.stringify(goodSettings(discord, folder.path))}, () => {}, ${JSON.stringify({ api: discord.api, ...special })});`;
  discord.requests.length = 0;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'inherit' });
  const gone = new Promise((resolve) => child.once('exit', resolve));
  folder.closeFirst(() => void child.kill('SIGKILL'));
  await until('the program', () => discord.requests.some((r) => r.method === 'PUT'), 20_000);
  return {
    killed: () => child.killed, gone,
    async kill() {
      child.kill('SIGKILL');
      await gone;
    },
  };
}

/** The whole bot, connected to a stand-in for Discord. Unless `limits` says otherwise, "a second" is so short that nothing waits for its turn. */
export async function begin(t: TestContext, pace: Partial<Pace> = {}, limits: Partial<Limits> = { second: 5 }, settings: Partial<Settings> = {}, special: Pick<Special, 'now' | 'postingEvery' | 'tickEvery'> = {}) {
  const discord = new FakeDiscord();
  const folder = dataFolder(t);
  const logged: string[] = [];
  const log: Log = (level, event, fields) => logged.push(JSON.stringify({ level, event, ...fields }));
  await discord.start();
  folder.closeFirst(() => discord.stop());
  const run = async (changes: Partial<Settings>) => {
    const started = await startBot({ ...goodSettings(discord, folder.path), ...changes }, log, { api: discord.api, pace, limits, tickEvery: 20, ...special });
    assert.ok(started.ok);
    await until('commands to be registered', () => discord.requests.some((r) => r.method === 'PUT'));
    return started.value;
  };
  let bot: Awaited<ReturnType<typeof run>> | null = await run(settings);
  const stop = async () => {
    await bot?.stop();
    bot = null;
  };
  folder.closeFirst(stop);

  const text = (token: string, at = 0) => discord.replies.get(token)?.[at]?.text;
  /** Uses the command and waits for the answer. */
  const ask = async (user = discord.moderator, command = 'clear', options: GivenOptions = {}) => {
    const token = discord.command(user, command, options);
    await until('an answer to the command', () => text(token), 10_000);
    const reply = discord.replies.get(token)?.[0];
    assert.ok(reply);
    return { token, reply, confirm: reply.buttons.find((b) => b.label === 'Confirm')?.id ?? '' };
  };
  const report = (token: string) => until('the report', () => /^Deleted /.test(text(token) ?? '') && text(token), 20_000);
  const clear = async (user = discord.moderator, options: GivenOptions = {}) => {
    const { token, confirm } = await ask(user, 'clear', options);
    return report(discord.press(user, confirm, token));
  };
  /** Confirms a clear and answers its token once it runs. */
  const confirmed = async (options: GivenOptions = {}) => {
    const { token, confirm } = await ask(discord.moderator, 'clear', options);
    discord.press(discord.moderator, confirm, token);
    return token;
  };
  const start = async (changes = settings) => {
    discord.requests.length = 0;
    bot = await run(changes);
  };
  /** Where the dashboard and the health address answer. */
  const address = () => `http://127.0.0.1:${bot?.port}`;
  /** Where the figures answer, when a port was set for them. */
  const figures = () => (bot === null || bot.metricsPort === null ? null : `http://127.0.0.1:${bot.metricsPort}/metrics`);
  return { discord, folder, address, figures, logged, text, ask, report, clear, confirmed, stop, start };
}
