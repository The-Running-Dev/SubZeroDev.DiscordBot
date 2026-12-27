import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fitMessage, requestFor, withoutFile } from './message.ts';

const note = '\n… The rest is in the attached file.';

test('S7.7: a text of up to 2,000 characters stays as it is, and a longer one ends with a whole line and has all of it in a file', () => {
  const exact = 'a'.repeat(2000);
  assert.deepEqual(fitMessage(exact), { text: exact });

  const lines = Array.from({ length: 300 }, (_, i) => `line ${i}`);
  const long = fitMessage(lines.join('\n'), 'as a file shows it');
  assert.ok(long.text.length <= 2000 && long.text.length > 1950);
  const shown = long.text.slice(0, -note.length).split('\n');
  assert.deepEqual(shown, lines.slice(0, shown.length));
  assert.deepEqual(long.file, { name: 'details.txt', text: 'as a file shows it' });
  assert.equal(fitMessage(lines.join('\n')).file?.text, lines.join('\n'));
});

test('a line that fits exactly is kept, and a text without lines is not cut through a character', () => {
  const room = 2000 - note.length;
  assert.equal(fitMessage(`${'a'.repeat(room)}\n${'b'.repeat(100)}`).text, 'a'.repeat(room) + note);
  assert.equal(fitMessage('a'.repeat(2001)).text, 'a'.repeat(room) + note);
  assert.equal(fitMessage(`${'a'.repeat(room - 1)}${'😀'.repeat(50)}`).text, 'a'.repeat(room - 1) + note);
});

test('S7.7: without its file a cut text says that something is missing, and a choice that needs the file is gone with its reason', () => {
  const text = Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n');
  const plain = { id: 'a', label: 'A' };
  const bare = withoutFile({ ...fitMessage(text), choices: [{ id: 'b', label: 'B', needsFile: 'So no B.' }, plain] });
  assert.ok(bare.text.length <= 2000 && bare.text.length > 1950);
  assert.match(bare.text, /line \d+\n… The rest is missing, because I may not attach files here\. So no B\.$/);
  const shown = bare.text.split('\n').slice(0, -1);
  assert.deepEqual(shown, text.split('\n').slice(0, shown.length));
  assert.deepEqual([bare.choices, bare.file], [[plain], undefined]);
  assert.match(withoutFile(fitMessage(text)).text, /may not attach files here\.$/);
});

test('an edit without a file removes the earlier one, and a new message says nothing about files', () => {
  assert.deepEqual(requestFor({ text: 'x' }, true).body.attachments, []);
  assert.equal('attachments' in requestFor({ text: 'x' }, false).body, false);
  assert.equal(requestFor({ text: 'x' }, true).files, undefined);
  const both = requestFor({ text: 'x', file: { name: 'a.txt', text: 'ü' } }, true);
  assert.deepEqual(both.body.attachments, [{ id: 0, filename: 'a.txt' }]);
  assert.equal(both.files?.[0]?.data.toString('utf8'), 'ü');
});
