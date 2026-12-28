import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { found, isExpected, secretsIn, tarFiles } from './find-secrets.ts';

const tool = join(import.meta.dirname, 'find-secrets.ts');
// Put together here, so that this file holds nothing that looks like one.
const token = ['M'.repeat(24), 'a'.repeat(6), 'b'.repeat(38)].join('.');

test('S29.4: a token is found by its shape, and a secret or message text by its value', () => {
  assert.deepEqual(found(`x ${token} y`, []), ['a Discord bot token']);
  assert.deepEqual(found(`https://discord.com/api/webhooks/${'1'.repeat(18)}/${'w'.repeat(68)}`, []), ['a Discord webhook address']);
  assert.deepEqual(found(`ghp_${'a'.repeat(36)}`, []), ['a GitHub token']);
  assert.deepEqual(found('DISCORD_TOKEN=your-token-here, secret-interaction-12', []), []);
  const exact = secretsIn('# c\nDISCORD_TOKEN=abcdefghij\r\nDISCORD_CLIENT_SECRET="klmnopqrst"\nPUBLIC_URL=http://localhost:8080\n');
  assert.deepEqual(exact, [['the value of DISCORD_TOKEN', 'abcdefghij'], ['the value of DISCORD_CLIENT_SECRET', 'klmnopqrst']]);
  assert.deepEqual(found('... klmnopqrst ...', exact), ['the value of DISCORD_CLIENT_SECRET']);
});

test('S29.4: the run fails on a finding and does not print it', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'bot-test-secrets-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const clean = join(folder, 'clean.log');
  const dirty = join(folder, 'dirty.log');
  writeFileSync(clean, 'started\n');
  // Across the place where two pieces of the file meet.
  writeFileSync(dirty, `${'.'.repeat(65_520)}${token} hello there\n`);

  assert.match(execFileSync(process.execPath, [tool, clean], { encoding: 'utf8' }), /nothing found/);
  const run = spawnSync(process.execPath, [tool, '--text', 'hello there', clean, dirty], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /dirty\.log: \d+ bytes, FOUND a Discord bot token, the message text looked for/);
  assert.ok(!run.stdout.includes(token) && !run.stdout.includes('hello there'));
});

test('S29.4: a log that Windows PowerShell wrote, and text that is not English, are read too', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'bot-test-utf16-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const wide = join(folder, 'wide.log');
  const plain = join(folder, 'plain.log');
  writeFileSync(wide, Buffer.from(`\ufeff${'.'.repeat(40_000)}${token}\r\n`, 'utf16le'));
  writeFileSync(plain, 'she said h\u00e9llo w\u00f6rld\n');
  const run = spawnSync(process.execPath, [tool, '--text', 'h\u00e9llo w\u00f6rld', wide, plain], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /wide\.log: \d+ bytes, FOUND a Discord bot token/);
  assert.match(run.stdout, /plain\.log: \d+ bytes, FOUND the message text looked for/);
});

test('S29.4: a run that has nothing to look for, or nowhere to look, fails', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'bot-test-env-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, '.env'), 'PUBLIC_URL=http://localhost:8080\n');
  writeFileSync(join(folder, 'clean.log'), 'started\n');
  assert.notEqual(spawnSync(process.execPath, [tool, '--env', join(folder, '.env'), join(folder, 'clean.log')]).status, 0);
  assert.notEqual(spawnSync(process.execPath, [tool]).status, 0);
  assert.deepEqual(secretsIn('export DISCORD_TOKEN=abcdefghij'), [['the value of DISCORD_TOKEN', 'abcdefghij']]);
});

test('S29.4: the files of an archive are read one by one, and only the known test keys are let through', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'bot-test-tar-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const long = `${'deep-'.repeat(30)}.txt`;
  writeFileSync(join(folder, 'one'), 'first');
  writeFileSync(join(folder, long), 'x'.repeat(600));
  execFileSync('tar', ['-cf', 'all.tar', 'one', long], { cwd: folder });
  const files = [...tarFiles(readFileSync(join(folder, 'all.tar')))].map(([name, data]) => [name, data.length]);
  assert.deepEqual(files, [['one', 5], [long, 600]]);

  assert.ok(isExpected('usr/lib/x86_64-linux-gnu/libgnutls.so.30.34.3', 'a private key'));
  assert.ok(!isExpected('usr/lib/x86_64-linux-gnu/libgnutls.so.30.34.3', 'a Discord bot token'));
  assert.ok(!isExpected('app/src/libgnutls.so', 'a private key'));
});
