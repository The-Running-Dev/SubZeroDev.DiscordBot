import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareSnowflakes, type Millis, newEntityId, parseSnowflake, type Snowflake, snowflakeAt, timeOf } from './index.ts';

const id = (text: string): Snowflake => parseSnowflake(text) ?? assert.fail(`not an ID: ${text}`);

test('S1.10 an ID too large for an ordinary number is compared without change', () => {
  const large = id('9007199254740993');
  assert.equal(large, '9007199254740993');
  assert.equal(compareSnowflakes(large, id('9007199254740992')), 1);
  assert.equal(compareSnowflakes(id('9007199254740992'), large), -1);
  assert.equal(compareSnowflakes(large, large), 0);
  assert.equal(compareSnowflakes(id('99'), id('100')), -1);
});

test('text that is not an ID is refused', () => {
  for (const text of ['', '-1', '1.5', '01', ' 1', '1e3', 'abc', '18446744073709551616', '1\n']) assert.equal(parseSnowflake(text), null, text);
  assert.equal(parseSnowflake('18446744073709551615'), '18446744073709551615');
});

test('IDs and times convert both ways', () => {
  assert.equal(timeOf(id('175928847299117063')), 1462015105796);
  const time = 1_798_000_000_123 as Millis;
  assert.equal(timeOf(snowflakeAt(time)), time);
  assert.equal(compareSnowflakes(snowflakeAt(time), snowflakeAt((time + 1) as Millis)), -1);
  assert.equal(snowflakeAt(0 as Millis), '0');
});

test('entity IDs sort by time and never repeat', () => {
  const early = newEntityId(1_798_000_000_000 as Millis);
  const late = newEntityId(1_798_000_000_001 as Millis);
  assert.ok(early < late);
  assert.notEqual(early, newEntityId(1_798_000_000_000 as Millis));
});
