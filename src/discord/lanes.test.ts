import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { GuildId } from '../core/index.ts';
import { createTurns, type Lane, type Turn } from './lanes.ts';

const a = '1' as GuildId;
const b = '2' as GuildId;
const never = new AbortController().signal;
/** Lets every promise that can go on do so. */
const settle = () => new Promise(setImmediate);

/** `asked` lists who got a turn, in order, and when. A turn is used at once unless `hold` is set. */
function counting(t: TestContext, second = 1000) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const take = createTurns(second);
  const given: { guild: GuildId | null; lane: Lane; at: number; turn: Turn }[] = [];
  const answers: string[] = [];
  return {
    given, answers,
    ask(guild: GuildId | null, lane: Lane, times = 1, { hold = false, signal = never } = {}) {
      for (let i = 0; i < times; i += 1) {
        void take(guild, lane, signal).then((turn) => {
          if (typeof turn === 'string') {
            answers.push(turn);
            return;
          }
          given.push({ guild, lane, at: now, turn });
          if (!hold) turn.sent();
        });
      }
      return settle();
    },
    async pass(ms: number) {
      for (let i = 0; i < ms; i += 10) {
        now += 10;
        t.mock.timers.tick(10);
        await settle();
      }
    },
    /** The most turns of these lanes within any second. */
    most(...lanes: Lane[]) {
      const times = given.filter((g) => lanes.includes(g.lane)).map((g) => g.at);
      return Math.max(...times.map((at) => times.filter((other) => other >= at && other < at + second).length));
    },
  };
}

test('S9.2 in any second clears get 30 turns at most, and all lanes together 50', async (t) => {
  const turns = counting(t);
  await turns.ask(a, 'background', 120);
  await turns.pass(500);
  await turns.ask(b, 'interactive', 60);
  await turns.pass(5000);
  assert.equal(turns.given.length, 180);
  assert.equal(turns.most('background'), 30);
  assert.equal(turns.most('background', 'interactive', 'events'), 50);
});

test('S9.2 a command goes out at once while clears wait, and before automatic work', async (t) => {
  const turns = counting(t);
  await turns.ask(a, 'background', 100);
  await turns.ask(a, 'events', 30);
  await turns.ask(a, 'interactive', 10);
  assert.deepEqual([turns.given.length, turns.most('background'), turns.most('events')], [50, 30, 20]);
  await turns.pass(1000);
  assert.deepEqual(turns.given.slice(50, 70).map((g) => g.lane), [...Array(10).fill('interactive'), ...Array(10).fill('events')]);
});

test('invariant 50: a lane goes round the servers in turn', async (t) => {
  const turns = counting(t);
  await turns.ask(a, 'background', 60);
  await turns.ask(b, 'background', 3);
  await turns.pass(1000);
  assert.deepEqual(turns.given.slice(30, 37).map((g) => g.guild), [a, b, a, b, a, b, a]);
});

test('a turn counts from the moment its request goes out, and not at all if it never does', async (t) => {
  const turns = counting(t);
  await turns.ask(a, 'background', 30, { hold: true });
  await turns.ask(b, 'background', 30);
  await turns.pass(5000);
  assert.equal(turns.given.length, 30);
  turns.given[0]?.turn.sent();
  turns.given[0]?.turn.done();
  await turns.pass(500);
  assert.equal(turns.given.length, 30);
  turns.given[1]?.turn.done();
  await settle();
  assert.equal(turns.given.length, 31);
  await turns.pass(500);
  assert.equal(turns.given.length, 32);
});

test('whoever gives up while waiting gets no turn, and the others keep their place', async (t) => {
  const turns = counting(t);
  const halt = new AbortController();
  await turns.ask(a, 'background', 30);
  await turns.ask(a, 'background', 1, { signal: halt.signal });
  await turns.ask(a, 'background', 1);
  halt.abort();
  await settle();
  assert.deepEqual(turns.answers, ['gaveUp']);
  await turns.ask(b, 'background', 1, { signal: halt.signal });
  assert.deepEqual(turns.answers, ['gaveUp', 'gaveUp']);
  await turns.pass(1000);
  assert.equal(turns.given.length, 31);
  // With room there is nothing to wait for.
  await turns.ask(b, 'background', 1, { signal: halt.signal });
  assert.equal(turns.given.length, 32);
});

test('of the automatic requests of one server 500 may wait', async (t) => {
  const turns = counting(t);
  await turns.ask(a, 'events', 551);
  await turns.ask(b, 'events', 1);
  assert.deepEqual([turns.given.length, turns.answers], [50, ['tooBusy']]);
  await turns.ask(a, 'background', 501);
  assert.equal(turns.answers.length, 1);
});
