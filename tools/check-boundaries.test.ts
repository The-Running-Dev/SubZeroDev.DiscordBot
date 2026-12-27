import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { allowed, findCycle, findViolations } from './check-boundaries.ts';

function check(files: Record<string, string>): string[] {
  const src = mkdtempSync(join(tmpdir(), 'boundaries-'));
  try {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(src, name)), { recursive: true });
      writeFileSync(join(src, name), text);
    }
    return findViolations(src);
  } finally {
    rmSync(src, { recursive: true });
  }
}

test('the design table has no cycle, and a cycle is found', () => {
  assert.equal(findCycle(allowed), null);
  assert.deepEqual(findCycle({ a: ['b'], b: ['a'] }), ['a', 'b', 'a']);
});

test('a downward import through index.ts passes', () => {
  assert.deepEqual(check({ 'clearing/index.ts': "import { x } from '../core/index.ts';\nimport { y } from './engine.ts';" }), []);
});

test('an upward import fails, whatever its form', () => {
  const expected = ['core/index.ts: core may not depend on app'];
  assert.deepEqual(check({ 'core/index.ts': "import type { x } from '../app/index.ts';" }), expected);
  assert.deepEqual(check({ 'core/index.ts': "export * from '../app/index.ts';" }), expected);
  assert.deepEqual(check({ 'core/index.ts': "await import('../app/index.ts');" }), expected);
  assert.deepEqual(check({ 'core/index.ts': "import {\n  x,\n} from '../app/index.ts';" }), expected);
});

test('reaching past index.ts, an unknown module and a stray Discord package fail', () => {
  assert.deepEqual(check({ 'store/index.ts': "import { x } from '../core/ids.ts';" }), ['store/index.ts: import core through its index.ts']);
  assert.deepEqual(check({ 'extra/index.ts': '' }), ['extra/index.ts: not inside a module named in the design']);
  assert.deepEqual(check({ 'access/index.ts': "import { x } from 'discord-api-types/v10';" }), ['access/index.ts: uses discord-api-types/v10; only discord may']);
});
