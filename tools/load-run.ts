// S29.3: the bot, as a program of its own, against a stand-in for Discord with 100 servers, at the pace it really uses.
// Clears run in 10 servers at a time while commands arrive all over. Every command must be answered within 3 seconds: that
// is the first thing Discord hears back, which is "working on it" where the result takes longer. The result is timed too.
//
//   node tools/load-run.ts [--hours 24] [--out <folder>]
//
// The folder gets the bot's log, its database and `result.txt`. Exit 0 means the run met the target.
import { spawn } from 'node:child_process';
import { appendFileSync, createWriteStream, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import type { Snowflake } from '../src/core/index.ts';
import { goodSettings } from '../src/testing/bot.ts';
import { FakeDiscord } from '../src/testing/discord.ts';

const { values } = parseArgs({ options: { hours: { type: 'string', default: '24' }, out: { type: 'string' } } });
const hours = Number(values.hours);
if (!(hours > 0)) throw new Error('--hours needs a number above 0');
const out = resolve(values.out ?? mkdtempSync(join(tmpdir(), 'bot-load-')));
mkdirSync(out, { recursive: true });

const servers = 100;
const atOnce = 10;
/** The longest Discord waits for a command to be answered. */
const target = 3000;

const say = (line: string) => {
  const stamped = `${new Date().toISOString()} ${line}`;
  appendFileSync(join(out, 'result.txt'), `${stamped}\n`);
  process.stdout.write(`${stamped}\n`);
};

const discord = new FakeDiscord();
await discord.start();

// The moderator may also warn members and change settings, so that no command of the run is turned away.
const manageServer = 1n << 5n;
const timeOutMembers = 1n << 40n;
discord.rolePermissions.set(discord.moderatorRole, (discord.rolePermissions.get(discord.moderatorRole) ?? 0n) | manageServer | timeOutMembers);

const places: { server: Snowflake; channel: Snowflake; to: { messages: unknown[] } }[] = [];
for (let n = 0; n < servers; n++) {
  if (n === 0) {
    places.push({ server: discord.guildId, channel: discord.channelId, to: discord });
    continue;
  }
  const server = String(1000 + n) as Snowflake;
  const channel = discord.addChannel('general', { guildId: server });
  discord.invite(server);
  places.push({ server, channel: channel.id, to: channel });
}

// Each answer is timed from when the command leaves Discord to when the bot's words reach it.
const settings = goodSettings(discord, out);
const code = `import { startBot } from './src/app/index.ts';
const bot = await startBot(${JSON.stringify(settings)}, (level, event, fields) => console.log(JSON.stringify({ level, event, ...fields })), ${JSON.stringify({ api: discord.api })});
if (!bot.ok) process.exit(1);
setInterval(() => console.log(JSON.stringify({ event: 'memory', rss: process.memoryUsage().rss })), 600_000);`;
const bot = spawn(process.execPath, ['--input-type=module', '-e', code], { cwd: join(import.meta.dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
const log = createWriteStream(join(out, 'bot.log'));
bot.stdout.pipe(log, { end: false });
bot.stderr.pipe(log, { end: false });
let ended: number | null = null;
bot.once('exit', (status) => (ended = status ?? -1));
process.once('exit', () => void bot.kill('SIGKILL'));

const registered = Date.now() + 60_000;
while (!discord.requests.some((r) => r.method === 'PUT')) {
  if (ended !== null || Date.now() > registered) throw new Error(`the bot did not start; see ${join(out, 'bot.log')}`);
  await wait(50);
}
await wait(5000);

const totals = { answers: 0, late: 0, unanswered: 0, refused: 0, slowest: 0, slowestOf: '', slowestResult: 0, clears: 0, stuck: 0 };

/** When the bot first answered each interaction. */
const heard = new Map<string, number>();
discord.intercept = (request) => {
  const [, kind, , token] = request.path.split('/');
  if (kind === 'interactions' && token !== undefined && !heard.has(token)) heard.set(token, Date.now());
  return null;
};

/** Waits for an interaction to be answered and for its result, and counts how long each took. */
async function answered(what: string, token: string, since: number, result = () => discord.replies.get(token)?.[0]?.text): Promise<string | null> {
  for (;;) {
    const text = result();
    const acknowledged = heard.get(token);
    if (acknowledged !== undefined && text !== undefined && text !== '') {
      const took = acknowledged - since;
      totals.answers += 1;
      if (took > target) {
        totals.late += 1;
        say(`late: ${what} took ${took} ms`);
      }
      if (took > totals.slowest) Object.assign(totals, { slowest: took, slowestOf: what });
      totals.slowestResult = Math.max(totals.slowestResult, Date.now() - since);
      // A command the bot turns away proves nothing about how fast it does the work.
      if (/turned off|^You (need|cannot)|Nothing was (changed|deleted)|went wrong/i.test(text)) {
        totals.refused += 1;
        if (totals.refused <= 20) say(`refused: ${what}: ${text.split('\n')[0]}`);
      }
      heard.delete(token);
      return text;
    }
    if (Date.now() - since > 60_000) {
      totals.unanswered += 1;
      say(`no answer to ${what}`);
      return null;
    }
    await wait(20);
  }
}

/** A command in that server's channel. Answers its token. */
function command(place: (typeof places)[number], user: Snowflake, name: string, options: Record<string, string> = {}): string {
  discord.commandsIn = place.channel;
  const token = discord.command(user, name, options);
  discord.commandsIn = discord.channelId;
  return token;
}

const end = Date.now() + hours * 3_600_000;
const clearing = new Set<Snowflake>();
let next = 0;

/** One clear after another, each in the next server that has none. */
async function clears(): Promise<void> {
  while (Date.now() < end && ended === null) {
    let place = places[next++ % servers];
    while (place === undefined || clearing.has(place.server)) place = places[next++ % servers];
    clearing.add(place.server);
    const to = place.to as { messages: unknown[] };
    discord.post(150, { to: place.to as never, content: 'SECRET-MESSAGE-TEXT' });
    discord.post(20, { to: place.to as never, content: 'SECRET-MESSAGE-TEXT', daysOld: 20 });

    const token = command(place, discord.moderator, 'clear');
    const asked = await answered('/clear', token, Date.now());
    const confirm = discord.replies.get(token)?.[0]?.buttons.find((b) => b.label === 'Confirm')?.id;
    if (asked !== null && confirm !== undefined) {
      discord.commandsIn = place.channel;
      const pressed = discord.press(discord.moderator, confirm, token);
      discord.commandsIn = discord.channelId;
      // The press shares its replies with the command, so its answer changes the first one.
      const changed = () => {
        const now = discord.replies.get(pressed)?.[0]?.text;
        return now === asked ? undefined : now;
      };
      await answered('Confirm', pressed, Date.now(), changed);
      const limit = Date.now() + 1_800_000;
      // The bot's own progress posts stay in the channel; what people wrote has to go.
      const left = () => (place.to as { messages: { content: string }[] }).messages.filter((m) => m.content === 'SECRET-MESSAGE-TEXT').length;
      while (left() > 0 && Date.now() < limit && ended === null) await wait(250);
      if (left() > 0) {
        totals.stuck += 1;
        say(`a clear did not finish: ${left()} messages left`);
      } else totals.clears += 1;
    } else if (asked !== null) {
      say(`/clear answered without Confirm: ${asked}`);
      totals.stuck += 1;
    }
    discord.replies.delete(token);
    to.messages = to.messages.slice(-5);
    clearing.delete(place.server);
  }
}

const others: [string, Snowflake, Record<string, string>][] = [
  ['about', discord.member, {}],
  ['rank', discord.member, {}],
  ['leaderboard', discord.member, {}],
  ['clears', discord.moderator, {}],
  ['history', discord.moderator, { member: discord.member }],
  ['settings', discord.moderator, {}],
  ['warn', discord.moderator, { member: discord.member, reason: 'load run' }],
];

/** The commands whose answer is still awaited. */
const awaited = new Set<Promise<unknown>>();

/** A command and a chat message every half second, each in another server. */
async function commands(): Promise<void> {
  for (let n = 0; Date.now() < end && ended === null; n++) {
    const place = places[(n * 7) % servers] as (typeof places)[number];
    const [name, user, options] = others[n % others.length] as (typeof others)[number];
    const since = Date.now();
    const token = command(place, user, name, options);
    const answer: Promise<unknown> = answered(`/${name}`, token, since).then(() => {
      discord.replies.delete(token);
      awaited.delete(answer);
    });
    awaited.add(answer);
    discord.say(discord.member, { channelId: place.channel });
    await wait(500);
  }
}

const summary = () => `${totals.answers} answers, ${totals.late} later than ${target} ms, ${totals.unanswered} missing, ${totals.refused} refused, slowest ${totals.slowest} ms (${totals.slowestOf}), slowest result ${totals.slowestResult} ms; ${totals.clears} clears finished, ${totals.stuck} not; ${clearing.size} running`;
const report = setInterval(() => say(summary()), Math.min(600_000, (hours * 3_600_000) / 4));
// The stand-in keeps every request it got, which a long run has no memory for.
const forget = setInterval(() => {
  discord.requests.length = 0;
}, 60_000);

say(`started: ${servers} servers, ${atOnce} clears at a time, ${hours} hours, folder ${out}`);
// Levels are off until a server turns them on; without them chat is not counted.
for (const place of places) {
  const since = Date.now();
  await answered('/feature', command(place, discord.moderator, 'feature', { feature: 'levels', state: 'on' }), since);
}
await Promise.all([commands(), ...Array.from({ length: atOnce }, clears)]);
// The last commands are waited for too, so that none is left out of the count.
await Promise.all(awaited);
clearInterval(report);
clearInterval(forget);

const met = ended === null && totals.answers > 0 && totals.clears > 0 && totals.late === 0 && totals.unanswered === 0 && totals.refused === 0 && totals.stuck === 0;
say(summary());
say(met ? 'met: every command was answered in time' : `not met${ended === null ? '' : `: the bot stopped with status ${ended}`}`);
bot.kill('SIGKILL');
log.end();
await discord.stop();
process.exitCode = met ? 0 : 1;
