import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ClearFilter } from '../clearing/index.ts';
import type { Millis, UserId } from '../core/index.ts';
import { describe, readMoment } from './filter.ts';

test('a date means its first moment in UTC, and a time can follow it', () => {
  assert.equal(readMoment('2026-12-31'), Date.UTC(2026, 11, 31));
  assert.equal(readMoment(' 2026-12-31 18:05 '), Date.UTC(2026, 11, 31, 18, 5));
  assert.equal(readMoment('2026-12-31T18:05'), Date.UTC(2026, 11, 31, 18, 5));
  assert.equal(readMoment('2028-02-29'), Date.UTC(2028, 1, 29));
});

for (const text of ['', 'yesterday', '31/12/2026', '2026-02-30', '2027-02-29', '2026-13-01', '2026-12-31 24:00', '2026-12-31 18:60', '2026-12-31 18', '2026-12-31 18:00:00', '2026-12-31 18:00+02:00', 'x2026-12-31']) {
  test(`"${text}" is not read as a date`, () => assert.equal(readMoment(text), null));
}

const at = 1_798_000_000_000 as Millis;
for (const [filter, text, inForum = false] of [
  [{}, 'every message in here, pinned ones included'],
  [{ keepPinned: true }, 'every message in here, except pinned ones'],
  [{ lastN: 1 }, 'the newest message in here, pinned ones included'],
  [{ lastN: 1500, keepPinned: true }, 'the newest 1,500 messages in here, not counting pinned ones, which stay'],
  [{ authorId: '7' as UserId, after: at }, 'every message from <@7> sent after <t:1798000000:f> in here, pinned ones included'],
  [{ authorKind: 'bots', before: at }, 'every message from bots, apps and webhooks sent before <t:1798000000:f> in here, pinned ones included'],
  [{ authorKind: 'people', after: at, before: at }, 'every message from people sent after <t:1798000000:f> and before <t:1798000000:f> in here, pinned ones included'],
  [{}, 'every post in here, pinned ones included', true],
  [{ lastN: 1, keepPinned: true }, 'the newest post in here, not counting pinned ones, which stay', true],
  [{ lastN: 20, authorId: '7' as UserId }, 'the newest 20 posts started by <@7> in here, pinned ones included', true],
  [{ after: at }, 'every post started after <t:1798000000:f> in here, pinned ones included', true],
  [{ authorKind: 'bots', before: at }, 'every post started by bots, apps and webhooks before <t:1798000000:f> in here, pinned ones included', true],
] as [Partial<ClearFilter>, string, true?][]) {
  test(`the preview says "${text}"`, () => assert.equal(describe({ keepPinned: false, ...filter }, 'here', inForum), text));
}
