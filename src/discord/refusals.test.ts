import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GuildId } from '../core/index.ts';
import type { Lane } from './lanes.ts';
import { type Origin, Refusals } from './refusals.ts';

const minute = 60_000;
const a = '1' as GuildId;
const b = '2' as GuildId;
const from = (guild: GuildId | null, lane: Lane = 'background', answer = false): Origin => ({ guild, lane, purpose: 'clearing', answer });

function refused(times: number, origin: Origin, at = 0, refusals = new Refusals(10 * minute)) {
  let last = false;
  for (let i = 0; i < times; i += 1) last = refusals.count(origin, at);
  return { refusals, last };
}

test('S9.3 the 50th refusal within 10 minutes pauses that server for 10 minutes, and no other', () => {
  const { refusals, last } = refused(49, from(a));
  assert.deepEqual([last, refusals.pausedUntil(from(a), 0)], [false, null]);
  assert.equal(refusals.count(from(a, 'interactive'), minute), true);
  for (const lane of ['interactive', 'events', 'background'] as const) assert.equal(refusals.pausedUntil(from(a, lane), minute), 11 * minute);
  assert.equal(refusals.pausedUntil(from(b), minute), null);
  assert.equal(refusals.pausedUntil(from(a), 11 * minute - 1), 11 * minute);
  assert.equal(refusals.pausedUntil(from(a), 11 * minute), null);
});

test('S9.3 refusals older than 10 minutes do not count, nor do those that were on their way when the pause began', () => {
  const { refusals } = refused(49, from(a));
  assert.equal(refusals.count(from(a), 10 * minute), false);
  refused(49, from(a), 10 * minute, refusals);
  assert.equal(refusals.pausedUntil(from(a), 10 * minute), 20 * minute);
  refused(60, from(a), 19 * minute, refusals);
  assert.equal(refusals.pausedUntil(from(a), 20 * minute), null);
  assert.equal(refusals.count(from(a), 20 * minute), false);
});

test('S9.3 after 5,000 refusals in total only commands go out, and after 8,000 nothing', () => {
  const { refusals } = refused(1, from(null));
  refused(4998, from(null), minute, refusals);
  assert.equal(refusals.pausedUntil(from(b), minute), null);
  refused(1, from(null), 2 * minute, refusals);
  // One less is enough, so the oldest decides.
  assert.deepEqual((['interactive', 'events', 'background'] as const).map((lane) => refusals.pausedUntil(from(b, lane), 2 * minute)), [null, 10 * minute, 10 * minute]);
  refused(2999, from(null), 3 * minute, refusals);
  assert.equal(refusals.pausedUntil(from(b, 'interactive'), 3 * minute), null);
  refused(1, from(null), 3 * minute, refusals);
  assert.equal(refusals.pausedUntil(from(b, 'interactive', true), 3 * minute), 10 * minute);
  assert.equal(refusals.pausedUntil(from(null, 'interactive'), 3 * minute), 10 * minute);
  assert.equal(refusals.pausedUntil(from(b, 'interactive'), 10 * minute), null);
  assert.equal(refusals.pausedUntil(from(b), 10 * minute), 11 * minute);
});

test('five refusals for one kind of work stop its automatic requests in that server', () => {
  const { refusals } = refused(5, from(a));
  assert.equal(refusals.pausedUntil(from(a, 'events'), 0), 10 * minute);
  assert.equal(refusals.pausedUntil(from(b, 'events'), 0), null);
  for (const lane of ['interactive', 'background'] as const) assert.equal(refusals.pausedUntil(from(a, lane), 0), null);
});

test('whoever uses a command in a paused server gets an answer, until one of those is refused', () => {
  const { refusals } = refused(50, from(a));
  const answer = from(a, 'interactive', true);
  assert.equal(refusals.pausedUntil(answer, minute), null);
  refusals.count(answer, minute);
  assert.equal(refusals.pausedUntil(answer, minute), 10 * minute);
  assert.equal(refusals.pausedUntil(answer, 10 * minute), null);
});
