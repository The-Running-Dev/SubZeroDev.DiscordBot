import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { dataFolder } from '../testing/data-folder.ts';
import { dataDirectoryProblem, readSettings, version } from './settings.ts';

const good = { DISCORD_TOKEN: 'secret-bot-token', DISCORD_CLIENT_SECRET: 'secret-client-secret', PUBLIC_URL: 'https://bot.example.com/' };
const wrongIn = (changes: Record<string, string | undefined>): string[] => readSettings({ ...good, ...changes }).problems.map((p) => p.setting);

test('S3.3 the three needed settings are enough, and the rest have defaults', () => {
  assert.deepEqual(readSettings(good), {
    settings: {
      token: 'secret-bot-token', clientSecret: 'secret-client-secret', publicUrl: 'https://bot.example.com', dataDirectory: '/data', port: 8080, metricsPort: null,
      sourceUrl: `https://github.com/The-Running-Dev/SubZeroDev.DiscordBot${version === '0.0.0' ? '' : `/tree/v${version}`}`, blockedGuildIds: [],
    },
    problems: [],
  });
});

test('S3.3 every missing setting is named at once, and a blank one counts as missing', () => {
  assert.deepEqual(readSettings({ DISCORD_TOKEN: '  ' }).problems.map((p) => p.setting), ['DISCORD_TOKEN', 'DISCORD_CLIENT_SECRET', 'PUBLIC_URL']);
});

for (const [address, allowed] of [
  ['http://example.com', false], ['http://localhost:8080', true], ['http://127.0.0.1:8080', true], ['http://[::1]:8080', true],
  ['http://localhost.example.com', false], ['http://localhost@example.com', false], ['https://bot.example.com/bot', true],
  ['ftp://example.com', false], ['bot.example.com', false], ['https://bot.example.com/?a=1', false],
] as const) {
  test(`S3.3 PUBLIC_URL ${address} is ${allowed ? 'accepted' : 'refused'}`, () => assert.deepEqual(wrongIn({ PUBLIC_URL: address }), allowed ? [] : ['PUBLIC_URL']));
}

for (const [port, allowed] of [['1', true], ['65535', true], ['0', false], ['65536', false], ['80a', false], ['', true]] as const) {
  test(`S3.3 PORT "${port}" is ${allowed ? 'accepted' : 'refused'}`, () => assert.deepEqual(wrongIn({ PORT: port }), allowed ? [] : ['PORT']));
}

test('S9.4 blocked servers are given by ID, with commas between them', () => {
  const blocked = (value: string) => readSettings({ ...good, BLOCKED_GUILD_IDS: value }).settings?.blockedGuildIds;
  assert.deepEqual(blocked(' 9007199254740993, 9007199254740995,'), ['9007199254740993', '9007199254740995']);
  assert.deepEqual(blocked(' '), []);
  for (const value of ['my server', '9007199254740993 9007199254740995', '9007199254740993,x']) assert.deepEqual(wrongIn({ BLOCKED_GUILD_IDS: value }), ['BLOCKED_GUILD_IDS']);
});

test('S3.3 a secret can come from a file, and a problem with it names the setting but never the value', (t) => {
  const { path } = dataFolder(t);
  const file = join(path, 'token');
  writeFileSync(file, 'token-from-file\n');
  const fromFile = { ...good, DISCORD_TOKEN: undefined, DISCORD_TOKEN_FILE: file };
  assert.equal(readSettings(fromFile).settings?.token, 'token-from-file');
  assert.deepEqual(wrongIn({ DISCORD_TOKEN_FILE: file }), ['DISCORD_TOKEN']);
  assert.deepEqual(wrongIn({ DISCORD_TOKEN: undefined, DISCORD_TOKEN_FILE: join(path, 'none') }), ['DISCORD_TOKEN_FILE']);
  writeFileSync(file, '\n');
  assert.deepEqual(wrongIn({ DISCORD_TOKEN: undefined, DISCORD_TOKEN_FILE: file }), ['DISCORD_TOKEN_FILE']);
  const spaced = readSettings({ ...good, DISCORD_TOKEN: 'hidden words' });
  assert.deepEqual(spaced.problems.map((p) => p.setting), ['DISCORD_TOKEN']);
  assert.doesNotMatch(JSON.stringify(spaced), /hidden/);
});

test('S3.3 the data folder is looked at without making it', (t) => {
  const { path } = dataFolder(t);
  const file = join(path, 'file');
  writeFileSync(file, '');
  assert.equal(dataDirectoryProblem(path), null);
  assert.equal(dataDirectoryProblem(join(path, 'new')), null);
  assert.equal(existsSync(join(path, 'new')), false);
  assert.equal(dataDirectoryProblem(file)?.setting, 'DATA_DIR');
});

test('S27.3 METRICS_PORT is off unless set, and must be a port of its own', () => {
  const read = (value: string | undefined) => readSettings({ ...good, METRICS_PORT: value }).settings?.metricsPort;
  assert.equal(read(undefined), null);
  assert.equal(read(' '), null);
  assert.equal(read('9100'), 9100);
  for (const value of ['0', '65536', '91a', '8080']) assert.deepEqual(wrongIn({ METRICS_PORT: value }), ['METRICS_PORT'], value);
});
