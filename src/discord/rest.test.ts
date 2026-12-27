import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GuildId } from '../core/index.ts';
import type { Origin } from './refusals.ts';
import { createRest, type Limits } from './rest.ts';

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

const guild = (id: string): GuildId => id as GuildId;
const clears = (id: string): Origin => ({ guild: guild(id), lane: 'background', purpose: 'clearing' });
const answered = (status: number, headers: Record<string, string> = {}) => new Response('{"code":50001,"message":"no"}', { status, headers: { 'content-type': 'application/json', ...headers } });
/** Lets as many requests through as a test sends, and keeps what was logged and what went out. */
function busy(answer: (path: string) => Response | Promise<Response>, limits: Partial<Limits> = {}) {
  const logged: { event: string; fields: object | undefined }[] = [];
  const sent: string[] = [];
  const made = createRest({
    token: 'token', limits: { second: 1, ...limits }, serverTime: () => 1_000_000, log: (_, event, fields) => void logged.push({ event, fields }),
    makeRequest: async (url) => {
      const path = new URL(url).pathname.replace('/api/v10', '');
      sent.push(path);
      return answer(path);
    },
  });
  return { ...made, logged, sent };
}

test('S9.3 after 50 refusals nothing goes out for that server, and other servers go on', async (t) => {
  const { send, stop, logged, sent } = busy((path) => (path.startsWith('/bad') ? answered(403) : answered(200)), { refusals: 60_000 });
  t.after(stop);
  for (let i = 0; i < 50; i += 1) assert.deepEqual(await send('get', `/bad/${i}`, { origin: clears('1') }), { ok: false, error: { module: 'discord', code: 'forbidden' } });
  assert.deepEqual(logged, [{ event: 'discord.refusalsPaused', fields: { guildId: '1', minutes: 1 } }]);

  const held = await send('get', '/good', { origin: clears('1') });
  assert.ok(!held.ok && held.error.code === 'refusalsPaused');
  // The time Discord's clock will show, a minute after the refusal that was one too many.
  assert.ok(held.error.until > 1_050_000 && held.error.until <= 1_060_001, String(held.error.until));
  assert.ok((await send('get', '/good', { origin: clears('2') })).ok);
  assert.ok((await send('get', '/good', { origin: { guild: guild('1'), lane: 'interactive', answer: true } })).ok, 'a command is still answered');
  assert.equal(sent.length, 52);
});

test('S9.3 the pause ends by itself', async (t) => {
  const { send, stop } = busy((path) => (path === '/bad' ? answered(403) : answered(200)), { refusals: 300 });
  t.after(stop);
  await Promise.all(Array.from({ length: 50 }, () => send('get', '/bad', { origin: clears('1') })));
  assert.ok(!(await send('get', '/good', { origin: clears('1') })).ok);
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.ok((await send('get', '/good', { origin: clears('1') })).ok);
});

test('S9.3 a "too many requests" that Discord marks as shared is no refusal', async (t) => {
  const { send, stop, logged } = busy((path) => {
    if (seen.has(path)) return answered(200);
    seen.add(path);
    return shared();
  });
  const seen = new Set<string>();
  const shared = () => new Response('{"message":"slow down","retry_after":0.001,"global":false}', {
    status: 429, headers: { 'content-type': 'application/json', 'retry-after': '0.001', 'x-ratelimit-scope': 'shared' },
  });
  t.after(stop);
  for (let i = 0; i < 60; i += 1) assert.ok((await send('get', `/busy${i}`, { origin: clears('1') })).ok);
  assert.ok(logged.every((one) => one.event === 'discord.rateLimited'));
});

test('S9.3 a request that waited inside the library when the pause began is not sent', async (t) => {
  const release = Promise.withResolvers<void>();
  const { send, stop, sent } = busy(async (path) => {
    if (path === '/queue/first') await release.promise;
    return path.startsWith('/bad') ? answered(403) : answered(200);
  });
  t.after(stop);
  // The library sends requests of one kind one after another.
  const first = send('get', '/queue/first', { origin: clears('1') });
  const second = send('get', '/queue/first', { origin: clears('1') });
  for (let i = 0; i < 50; i += 1) await send('get', `/bad/${i}`, { origin: clears('1') });
  release.resolve();
  assert.ok((await first).ok);
  const held = await second;
  assert.ok(!held.ok && held.error.code === 'refusalsPaused');
  assert.equal(sent.filter((path) => path === '/queue/first').length, 1);
});

test('S9.2 requests let go together count from when each really goes out', async (t) => {
  const second = 400;
  const sent: number[] = [];
  const { send, stop } = createRest({
    token: 'token', limits: { second }, log: () => {},
    async makeRequest() {
      await Promise.resolve();
      // A busy computer.
      for (const began = performance.now(); performance.now() < began + 4;);
      sent.push(performance.now());
      return answered(200);
    },
  });
  t.after(stop);
  await Promise.all(Array.from({ length: 31 }, (_, i) => send('get', `/x${i}`, { origin: clears('1') })));
  const [first = 0, thirtieth = 0, next = 0] = [sent[0], sent[29], sent[30]];
  assert.ok(thirtieth - first > 100, 'too fast to tell');
  assert.ok(next - thirtieth >= second - 20, `${next - thirtieth} ms`);
});

test('S9.3 a delete that perhaps happened is not reported as held back', async (t) => {
  let tries = 0;
  const { send, stop } = busy(async (path) => {
    if (path !== '/perhaps') return answered(403);
    tries += 1;
    throw Object.assign(new Error('network'), { code: 'ECONNRESET' });
  });
  t.after(stop);
  const origin: Origin = { guild: guild('1'), lane: 'events', purpose: 'clearing' };
  const perhaps = send('delete', '/perhaps', { origin });
  await Promise.all(Array.from({ length: 5 }, (_, i) => send('get', `/bad/${i}`, { origin })));
  assert.deepEqual(await perhaps, { ok: false, error: { module: 'discord', code: 'unavailable', mayHaveHappened: true } });
  assert.equal(tries, 1);
});

test('S9.2 a request the library itself holds back gives its turn back', async (t) => {
  let left = 1;
  const { send, stop } = busy(() => {
    left -= 1;
    return answered(200, { 'x-ratelimit-limit': '1', 'x-ratelimit-remaining': String(left), 'x-ratelimit-reset-after': '3', 'x-ratelimit-bucket': 'b' });
  }, { second: 60_000 });
  t.after(stop);
  const halt = new AbortController();
  assert.ok((await send('get', '/x', { origin: clears('1') })).ok);
  const waiting = Array.from({ length: 40 }, () => send('get', '/x', { origin: clears('1'), halt: halt.signal }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  // One turn is used up for a minute. Had the others kept theirs, this would wait as long.
  assert.ok((await Promise.race([send('get', '/other', { origin: clears('2') }), new Promise<{ ok: false }>((resolve) => setTimeout(resolve, 2000, { ok: false }))])).ok);
  halt.abort();
  await Promise.all(waiting);
});

test('S9.2 a request waiting for its turn is given up when it is no longer wanted', async (t) => {
  const { send, stop, sent } = busy(() => answered(200), { second: 60_000 });
  t.after(stop);
  await Promise.all(Array.from({ length: 30 }, (_, i) => send('get', `/x${i}`, { origin: clears('1') })));
  const halt = new AbortController();
  const waiting = [send('delete', '/y', { origin: clears('1'), halt: halt.signal }), send('delete', '/z', { origin: clears('1') })];
  setTimeout(() => halt.abort(), 20);
  assert.deepEqual(await waiting[0], { ok: false, error: { module: 'discord', code: 'unavailable', mayHaveHappened: false } });
  stop();
  assert.deepEqual(await waiting[1], { ok: false, error: { module: 'discord', code: 'unavailable', mayHaveHappened: false } });
  assert.equal(sent.length, 30);
});
