import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { type TestContext, test } from 'node:test';
import { FakeDiscord } from '../src/testing/discord.ts';

const repository = resolve(import.meta.dirname, '..');
const script = join(repository, 'release/run-checklist.ps1');
const hasPowerShell = (() => {
  try {
    execFileSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const skip = hasPowerShell ? false : 'PowerShell is not installed';

/** A test server, and a copy of the checklist for the script to write into. */
async function set(t: TestContext) {
  const discord = new FakeDiscord();
  await discord.start();
  t.after(() => discord.stop());
  // The bot may make channels here, as the checklist asks of the test server.
  discord.rolePermissions.set(discord.guildId, (discord.rolePermissions.get(discord.guildId) ?? 0n) | (1n << 4n));
  const root = mkdtempSync(join(tmpdir(), 'bot-test-checklist-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'release'));
  copyFileSync(join(repository, 'release/checklist.md'), join(root, 'release/checklist.md'));
  writeFileSync(join(root, '.env'), `DISCORD_TOKEN=${discord.token}\n`);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "require(\'fs\').writeFileSync(\'tested\', \'\')"' } }));

  const channel = (id: string) => {
    const made = discord.others.find((one) => one.id === id);
    assert.ok(made, `no channel ${id}`);
    return made;
  };
  /** Runs the script. `person` is told each line it prints, and does what a person would. */
  const run = async (parameters: string[], person: (line: string) => void = () => {}) => {
    const child = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-File', script, '-Root', root, '-ApiBase', `${discord.api}/v10`, '-NoDocker', '-PollSeconds', '0.1', '-SettleSeconds', '0.3', '-TimeoutMinutes', '1', ...parameters]);
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', (line) => {
        output += `${line}\n`;
        person(line);
      });
    }
    const code = await new Promise<number | null>((done) => child.once('close', done));
    assert.ok(!output.includes(discord.token), 'the token was printed');
    return { code, output };
  };
  const results = () => new Map([...readFileSync(join(root, 'release/checklist.md'), 'utf8').matchAll(/^\| (\d+\.\d+) \|.*\|([^|\n]*)\|$/gm)].map(([, id, result]) => [id, result?.trim().split(' ')[0]]));
  return { discord, root, channel, run, results };
}

const commandIn = /In https:\/\/discord\.com\/channels\/100\/(\d+) run:? (.+)/;

test('the checklist script sees what a command did and writes the result', { skip, timeout: 120_000 }, async (t) => {
  const { discord, root, channel, run, results } = await set(t);
  const { code, output } = await run(['-GuildId', discord.guildId, '-Only', '2.1,3.1,8.2,14.1,31.2'], (line) => {
    const pin = /Pin the message 'checklist 1' yourself: \S+\/(\d+)\/(\d+)/.exec(line);
    const pinned = pin && channel(pin[1] ?? '').messages.find((one) => one.id === pin[2]);
    if (pinned) pinned.pinned = true;
    const [, id, command] = commandIn.exec(line) ?? [];
    if (!id || !command) return;
    const place = channel(id);
    if (command.startsWith('/clear, then')) place.messages = [];
    if (command.startsWith('/clear last: 3')) place.messages = place.messages.slice(0, -3);
    if (command.startsWith('/clear keep-pinned: True')) place.messages = place.messages.filter((one) => one.pinned);
    if (command.startsWith('/slowmode')) place.properties.rate_limit_per_user = 30;
  });
  assert.equal(code, 0, output);
  assert.deepEqual(['2.1', '3.1', '8.2', '14.1', '31.2', '2.2'].map((id) => results().get(id)), ['pass', 'pass', 'pass', 'pass', 'pass', ''], output);
  assert.match(output, /Nothing left open\./);
  assert.ok(existsSync(join(root, 'tested')), 'npm test did not run');
});

test('the checklist script waits for a channel added to a scheduled category to be cleared', { skip, timeout: 120_000 }, async (t) => {
  const { discord, run, results } = await set(t);
  const named = (name: string) => discord.others.find((one) => one.name === name);
  let early = false;
  let waiting: NodeJS.Timeout | undefined;
  t.after(() => clearTimeout(waiting));
  const { code, output } = await run(['-GuildId', discord.guildId, '-Only', '4.3'], (line) => {
    if (line.includes('/schedule add channel: (the category checklist-4-3)')) {
      const first = named('checklist-4-3-first');
      if (first) first.messages = [];
    }
    if (line.includes('waiting for the log to name it') && named('checklist-4-3-added')?.messages.length) early = true;
    if (!line.includes('which clears the added channel')) return;
    // Left a while, so that a script that does not look at the channel is caught moving on.
    waiting = setTimeout(async () => {
      const added = named('checklist-4-3-added');
      const log = named('checklist-log');
      if (!added || !log) return;
      added.messages = [];
      await fetch(`${discord.api}/v10/channels/${log.id}/messages`, {
        method: 'POST', headers: { authorization: `Bot ${discord.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ content: `A channel was added to its category\nChannel: <#${added.id}>` }),
      });
    }, 1_500);
  });
  assert.equal(code, 0, output);
  assert.ok(!early, output);
  assert.match(output, /4\.3 if you saw it, -Seen 4\.3/);
  assert.equal(results().get('4.3'), '', output);
});

test('the checklist script does not take messages an earlier run deleted for a new scheduled run', { skip, timeout: 120_000 }, async (t) => {
  const { discord, root, run, results } = await set(t);
  const saved = join(root, 'release/.run/state.json');
  /** As if a day had passed since the messages were posted. */
  const age = () => {
    const state = JSON.parse(readFileSync(saved, 'utf8'));
    state.agedAt = new Date(Date.now() - 26 * 3_600_000).toISOString();
    writeFileSync(saved, JSON.stringify(state));
    return state.agedSent as string[];
  };
  const first = await run(['-GuildId', discord.guildId, '-Only', '4.1']);
  assert.match(first.output, /4\.1 LATER/);
  const sent = age();
  const second = await run(['-Only', '4.1'], (line) => {
    const place = discord.others.find((one) => one.name === 'checklist-4-1');
    if (place && line.includes('/schedule add channel: #checklist-4-1')) place.messages = place.messages.filter((one) => !sent.includes(one.id));
  });
  assert.equal(results().get('4.1'), 'pass', second.output);

  age();
  const third = await run(['-Only', '4.1']);
  assert.equal(third.code, 0, third.output);
  assert.match(third.output, /4\.1 LATER/);
  assert.doesNotMatch(third.output, /Run: \/schedule add/);
});

test('the checklist script writes fail when the wrong messages went, and keeps what only eyes can judge', { skip, timeout: 120_000 }, async (t) => {
  const { discord, root, channel, run, results } = await set(t);
  const first = await run(['-GuildId', discord.guildId, '-Only', '3.1,9.2,1.1'], (line) => {
    const [, id, command] = commandIn.exec(line) ?? [];
    if (!id || !command) return;
    const place = channel(id);
    // The oldest three go, which is not what "last: 3" means.
    if (command.startsWith('/clear last: 3')) place.messages = place.messages.slice(3);
    if (command.startsWith('/clear skip-confirmation')) place.messages = [];
  });
  assert.equal(first.code, 0, first.output);
  assert.equal(results().get('3.1'), 'fail', first.output);
  assert.equal(results().get('9.2'), '', first.output);
  assert.match(first.output, /9\.2 if you saw it, -Seen 9\.2/);
  assert.match(first.output, /1\.1 needs -OldChannelId/);

  // The server is remembered, what has run is not run again, and what was seen is written down.
  const channels = discord.others.length;
  const second = await run(['-Skip', '1.1', '-Only', '9.2', '-Seen', '9.2,29.1,2.2']);
  assert.equal(second.code, 0, second.output);
  assert.equal(discord.others.length, channels);
  assert.deepEqual(['9.2', '29.1', '2.2'].map((id) => results().get(id)), ['pass', 'pass', ''], second.output);
  assert.match(second.output, /2\.2 has not run through yet/);

  // A step that ran through once, and now finds a fault, can no longer be recorded as seen.
  const saved = join(root, 'release/.run/state.json');
  const state = JSON.parse(readFileSync(saved, 'utf8'));
  state.done['2.2'] = true;
  writeFileSync(saved, JSON.stringify(state));
  const failed = await run(['-Only', '2.2'], (line) => {
    const [, id, command] = commandIn.exec(line) ?? [];
    // The channel goes, and none takes its place.
    if (id && command?.startsWith('/clear method: recreate')) discord.others = discord.others.filter((one) => one.id !== id);
  });
  assert.equal(results().get('2.2'), 'fail', failed.output);
  const after = await run(['-Seen', '2.2']);
  assert.equal(results().get('2.2'), 'fail', after.output);

  // Cleaning up takes away only what the script made, and only when told twice.
  const own = discord.addChannel('keep-me');
  const refused = await run(['-Cleanup']);
  assert.notEqual(refused.code, 0, refused.output);
  assert.ok(discord.others.length > 1);
  const cleaned = await run(['-Cleanup', '-Force']);
  assert.equal(cleaned.code, 0, cleaned.output);
  assert.deepEqual(discord.others.map((one) => one.id), [own.id], cleaned.output);
  assert.throws(() => readFileSync(join(root, 'release/.run/state.json')));
});
