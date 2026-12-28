import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { problems } from './check-release.ts';

const read = (file: string): string => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const checklist = read('release/checklist.md');

test('S29.1: the checklist has steps for every line of the definition of done, except the public bot', () => {
  const done = read('design/00-brief.md').split('## Definition of done')[1]?.split('\n## ')[0] ?? '';
  const lines = done.split(/\n- /).slice(1).map((line) => line.split(/\n\n/)[0]?.replace(/\s+/g, ' ').trim() ?? '');
  assert.ok(lines.length > 30, `${lines.length} lines`);
  const [before = ''] = checklist.split('\n## After publishing');
  for (const line of lines.filter((l) => !l.startsWith('The public bot counts as launched'))) {
    const section = before.split(`\n> ${line}\n`)[1]?.split('\n### ')[0];
    assert.match(section ?? '', /^\| \d+\.\d+ \|/m, line);
  }
});

test('S29.5: a release is refused until the tag names the version and every step before publishing passed', () => {
  const list = '| Step | Do | Expect | Result |\n| --- | --- | --- | --- |\n| 1.1 | a | b | pass 2027-01-02 |\n| 1.2 | a | b | Pass |\n\n## After publishing\n| 2.1 | a | b |  |\n';
  assert.deepEqual(problems('v1.0.0', '1.0.0', list), []);
  assert.deepEqual(problems('v1.0.1', '1.0.0', list), ['the tag v1.0.1 does not name the version 1.0.0 of package.json']);
  assert.deepEqual(problems('v1.0.0', '1.0.0', list.replace('| Pass |', '| fail |').replace('pass 2027-01-02', '')), [
    'not passed in release/checklist.md: 1.1, 1.2',
  ]);
  assert.deepEqual(problems('v1.0.0', '1.0.0', 'nothing'), ['the checklist has no steps']);
  // Rows typed by hand: none of these has passed.
  for (const row of ['| 1.3 | a | b |  | ', '| 1.3 | a | b | fail', '  | 1.3 | a | b | fail |', '|1.3| a | b | |', '| 1.3 | a | pass |', '| 1.3 | a | b | pass on amd64, FAIL on arm64 |']) {
    assert.deepEqual(problems('v1.0.0', '1.0.0', list.replace('| 1.2 |', `${row}\n| 1.2 |`)), ['not passed in release/checklist.md: 1.3'], row);
  }
});
