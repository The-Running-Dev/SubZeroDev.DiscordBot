import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRest } from './rest.ts';

function failingWith(problem: Error) {
  const { rest, send, stop } = createRest({ token: 'token', log: () => {} });
  rest.options.makeRequest = async () => { throw problem; };
  return async () => {
    try {
      return await send('post', '/x');
    } finally {
      stop();
    }
  };
}

for (const code of ['EAI_AGAIN', 'ENOTFOUND', 'ECONNRESET', 'UND_ERR_SOCKET']) {
  test(`${code} counts as Discord being unavailable`, async () => {
    const answer = await failingWith(Object.assign(new Error('network'), { code }))();
    assert.deepEqual(answer, { ok: false, error: { module: 'discord', code: 'unavailable', mayHaveHappened: true } });
  });
}

test('a bug is thrown, not taken for a network failure', async () => {
  await assert.rejects(failingWith(new TypeError('bug')), /unexpected failure in a post request: TypeError/);
});

const slowDown = (seconds: number) => new Response(JSON.stringify({ message: 'slow down', retry_after: seconds, global: false }), {
  status: 429, headers: { 'content-type': 'application/json', 'retry-after': String(seconds), 'x-ratelimit-scope': 'user' },
});

test('S3.8 stopping ends the wait for a turn, and the request is not sent any more', async () => {
  const { rest, send, stop } = createRest({ token: 'token', log: () => {} });
  let sent = 0;
  rest.options.makeRequest = async () => {
    sent += 1;
    return slowDown(30);
  };
  const halt = new AbortController();
  const started = performance.now();
  const answers = Promise.all([send('delete', '/x/1', { halt: halt.signal }), send('post', '/y'), send('delete', '/z/1')]);
  setTimeout(() => halt.abort(), 50);
  setTimeout(stop, 100);
  for (const answer of await answers) assert.deepEqual(answer, { ok: false, error: { module: 'discord', code: 'unavailable', mayHaveHappened: false } });
  assert.ok(performance.now() - started < 2000);
  assert.equal(sent, 3);
});

test('a request told to wait is sent again as often as Discord asks, also a post', async () => {
  const { rest, send, stop } = createRest({ token: 'token', log: () => {} });
  let sent = 0;
  rest.options.makeRequest = async () => {
    sent += 1;
    return sent <= 5 ? slowDown(0.01) : new Response('{"id":"1"}', { headers: { 'content-type': 'application/json' } });
  };
  assert.deepEqual(await send('post', '/x'), { ok: true, value: { id: '1' } });
  assert.equal(sent, 6);
  stop();
});
