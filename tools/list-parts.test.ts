import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fits, packagesIn, problems, systemPart } from './list-parts.ts';

function modules(t: test.TestContext, packages: Record<string, object>): string {
  const root = mkdtempSync(join(tmpdir(), 'bot-test-parts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [folder, manifest] of Object.entries(packages)) {
    mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, folder, 'package.json'), JSON.stringify(manifest));
  }
  return root;
}

test('S28.2: a package without a licence, or with one that does not fit AGPL-3.0, is named', (t) => {
  const found = packagesIn(modules(t, {
    good: { version: '1.0.0', license: 'MIT' },
    silent: { version: '2.0.0' },
    '@scope/old-gpl': { version: '3.0.0', license: 'GPL-2.0-only' },
    'good/node_modules/nested': { version: '4.0.0', license: 'SEE LICENSE IN terms.txt' },
    'old-form': { version: '5.0.0', licenses: [{ type: 'MIT' }] },
  }));
  assert.deepEqual(found.map((part) => part.name).sort(), ['@scope/old-gpl', 'good', 'nested', 'old-form', 'silent']);
  assert.deepEqual(problems(found).map((text) => text.split(' ')[0]).sort(), ['@scope/old-gpl', 'nested', 'old-form', 'silent']);
});

test('S28.2: a choice of licences needs one that fits, a sum needs all', () => {
  assert.equal(fits('(MIT OR GPL-2.0-only)'), true);
  assert.equal(fits('MIT AND Apache-2.0'), true);
  assert.equal(fits('MIT AND GPL-2.0-only'), false);
  assert.equal(fits('(MIT OR Apache-2.0) AND GPL-2.0-only'), false);
  assert.equal(fits('UNLICENSED'), false);
});

test('S28.2: a system package needs a licence file, and keeps what the file names', () => {
  assert.equal(systemPart('a', '1', null).licence, null);
  assert.equal(systemPart('a', '1', 'License: GPL-2+\n text\nLicense: MIT\nLicense: GPL-2+\n').licence, 'GPL-2+, MIT (/usr/share/doc/a/copyright)');
  assert.equal(systemPart('a', '1', 'Some words about who may copy this.').licence, 'see /usr/share/doc/a/copyright');
});

test('S28.2: the image build runs the check', () => {
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^RUN [^\n]*source=tools\/list-parts\.ts[^\n]*"\/tmp\/list-parts\.ts", "\/app", "\/app\/parts\.txt"\]$/m);
});

const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')) as {
  packages: Record<string, { version?: string; license?: string; resolved?: string; dev?: boolean }>;
};
const locked = Object.entries(lock.packages).filter(([path]) => path !== '');

test('S28.2: everything the bot depends on states a licence that fits', () => {
  const used = locked.filter(([, entry]) => entry.dev !== true).map(([path, entry]) => ({ name: path, version: entry.version ?? '?', licence: entry.license ?? null }));
  assert.ok(used.length > 5);
  assert.deepEqual(problems(used), []);
});

test('S28.3: every package comes from the public registry', () => {
  for (const [path, entry] of locked) assert.match(entry.resolved ?? '', /^https:\/\/registry\.npmjs\.org\//, path);
});
