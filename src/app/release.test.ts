import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { type Capability, type DiscordPermission, invitePermissions, needed } from '../access/index.ts';
import { definitions } from '../commands/index.ts';

const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');

test('S28.7: the instructions name every command and every subcommand', () => {
  for (const command of definitions) {
    assert.ok(readme.includes(`\`/${command.name}`), `/${command.name}`);
    for (const sub of command.subcommands ?? []) assert.match(readme, new RegExp(`\`(/${command.name} )?${sub.name}\``), `/${command.name} ${sub.name}`);
  }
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
