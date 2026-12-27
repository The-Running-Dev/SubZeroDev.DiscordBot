import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRest } from './rest.ts';

function failingWith(problem: Error) {
  const { rest, send } = createRest('token', undefined, () => {});
  rest.options.makeRequest = async () => { throw problem; };
  return async () => {
    try {
      return await send('post', '/x');
    } finally {
      rest.clearHashSweeper();
      rest.clearHandlerSweeper();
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
