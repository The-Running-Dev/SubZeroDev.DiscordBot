import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Millis } from '../core/index.ts';
import { nextRun, type Repeat } from './index.ts';

const at = (text: string): Millis => Date.parse(text) as Millis;
const sundays: Repeat = { kind: 'weekly', days: [0], time: '02:30' };
/** The moments a schedule runs, one after another, from `after`. */
const runs = (repeat: Repeat, after: string, count: number, timeZone = 'Europe/Berlin'): string[] => {
  let from = at(after);
  return Array.from({ length: count }, () => {
    from = nextRun(repeat, timeZone, from, at(after));
    return new Date(from).toISOString().slice(0, 16);
  });
};

test('S13.7: on the night clocks go forward, 02:30 runs once, at the next minute there is', () => {
  assert.deepEqual(runs(sundays, '2027-03-20T00:00Z', 3), ['2027-03-21T01:30', '2027-03-28T01:00', '2027-04-04T00:30']);
});

test('S13.7: on the night clocks go back, 02:30 runs once, the first time', () => {
  assert.deepEqual(runs(sundays, '2027-10-23T00:00Z', 3), ['2027-10-24T00:30', '2027-10-31T00:30', '2027-11-07T01:30']);
  // Between the first and the second 02:30 of that night.
  assert.deepEqual(runs(sundays, '2027-10-31T00:45Z', 1), ['2027-11-07T01:30']);
});

test('chosen weekdays at a time, also where the date there is not the date in UTC', () => {
  assert.deepEqual(runs({ kind: 'weekly', days: [1, 4], time: '00:15' }, '2027-01-01T00:00Z', 3, 'Pacific/Auckland'), ['2027-01-03T11:15', '2027-01-06T11:15', '2027-01-10T11:15']);
  assert.deepEqual(runs({ kind: 'weekly', days: [5], time: '23:00' }, '2027-01-01T00:00Z', 2, 'America/New_York'), ['2027-01-02T04:00', '2027-01-09T04:00']);
});

test('every so many hours counts from the anchor, and is always after the moment asked about', () => {
  const repeat: Repeat = { kind: 'everyHours', hours: 2 };
  const anchor = at('2027-01-01T00:00Z');
  const next = (after: string) => new Date(nextRun(repeat, 'UTC', at(after), anchor)).toISOString().slice(0, 16);
  assert.equal(next('2027-01-01T00:00Z'), '2027-01-01T02:00');
  assert.equal(next('2027-01-01T02:00Z'), '2027-01-01T04:00');
  assert.equal(next('2027-01-01T07:59Z'), '2027-01-01T08:00');
});
