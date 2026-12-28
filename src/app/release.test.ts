import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { type Capability, type DiscordPermission, invitePermissions, needed } from '../access/index.ts';
import { definitions } from '../commands/index.ts';

const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');

test('S28.7: the instructions name every command and every subcommand', () => {
  const lines = readme.split('\n');
  for (const command of definitions) {
    // The whole name: `/clears` does not count for `/clear`.
    const about = lines.filter((line) => new RegExp(`\`/${command.name}(?![a-z-])`).test(line));
    assert.ok(about.length > 0, `/${command.name}`);
    for (const sub of command.subcommands ?? []) {
      assert.ok(about.some((line) => line.includes(`\`/${command.name} ${sub.name}\``) || line.includes(`\`${sub.name}\``)), `/${command.name} ${sub.name}`);
    }
  }
});

test('S28.7: the instructions cover what an operator needs', () => {
  const topics = ['## Running it', '## Permissions', '## Commands', '## Upgrading', '**Going back:**', '## Backing up', '**What a restore brings back:**',
    '### Reaching it from elsewhere', '**Run one copy only.**'];
  for (const topic of topics) assert.ok(readme.includes(topic), topic);
});

/** Discord's numbers for the permissions, from its documentation. */
const bits: Record<DiscordPermission, number> = {
  kickMembers: 1, banMembers: 2, manageChannels: 4, manageServer: 5, addReactions: 6, viewChannel: 10, sendMessages: 11, manageMessages: 13, attachFiles: 15,
  readMessageHistory: 16, connect: 20, manageRoles: 28, manageThreads: 34, timeoutMembers: 40,
};
/** What the bot itself does; the other capabilities are asked of people only. */
const ofTheBot: Capability[] = ['clearInPlace', 'deleteThreads', 'recreateChannel', 'timeout', 'kick', 'ban', 'slowMode', 'grantRoles', 'post', 'react'];

test('S28.5: the invite link asks for what the features need, and for nothing else', () => {
  let asked = 0n;
  for (const capability of ofTheBot) {
    for (const permission of needed(capability, 'voice')) asked |= 1n << BigInt(bits[permission]);
  }
  assert.equal(invitePermissions, asked);
});

test('S29.5: the Compose file of a release differs from the one of the source only in where the image comes from', () => {
  const read = (file: string): string[] => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8').split(/\r?\n/);
  const own = read('compose.yaml').filter((line) => !/^ {4}(build|image):/.test(line));
  const released = read('compose.release.yaml');
  assert.deepEqual(released.filter((line) => !/^ {4}image:/.test(line)), own);
  assert.ok(released.some((line) => /^ {4}image: \$\{BOT_IMAGE:-ghcr\.io\/the-running-dev\/subzerodev-discordbot:latest\}$/.test(line)));
});
