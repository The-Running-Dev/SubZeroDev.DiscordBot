import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import type { Millis, Snowflake } from '../core/index.ts';
import { begin, until } from '../testing/bot.ts';

const day = 24 * 60 * 60 * 1000;
/** A server the bot is in too. */
const second = '101' as Snowflake;
/** A server the bot is in and the person is not. */
const theirs = '102' as Snowflake;
/** A server the person is in and the bot is not. */
const botless = '999' as Snowflake;

type Running = Awaited<ReturnType<typeof begin>>;

/** Someone's browser: keeps cookies and follows nothing by itself. */
function browser({ address, discord }: Running) {
  const cookies = new Map<string, string>();
  async function open(path: string, { method = 'GET', headers = {} }: { method?: string; headers?: Record<string, string> } = {}) {
    const sent = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const answer = await fetch(`${address()}${path}`, { method, redirect: 'manual', headers: { cookie: sent, ...headers } });
    for (const cookie of answer.headers.getSetCookie()) {
      const [pair = ''] = cookie.split(';');
      const at = pair.indexOf('=');
      if (pair.slice(at + 1) === '') cookies.delete(pair.slice(0, at));
      else cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const text = await answer.text();
    return { status: answer.status, headers: answer.headers, text, json: () => JSON.parse(text) };
  }
  /** Starts a sign-in and answers the state Discord would send back. */
  async function start(returnTo?: string) {
    const answer = await open(`/auth/sign-in${returnTo === undefined ? '' : `?returnTo=${encodeURIComponent(returnTo)}`}`);
    assert.equal(answer.status, 303);
    return new URL(answer.headers.get('location') ?? '');
  }
  async function signIn(userId: Snowflake = discord.moderator, guildIds: Snowflake[] = [discord.guildId], returnTo?: string) {
    const state = (await start(returnTo)).searchParams.get('state');
    const code = `code-${discord.signInTokens.length + 1}`;
    discord.signIns.set(code, { userId, guildIds });
    return open(`/auth/callback?code=${code}&state=${state}`);
  }
  const servers = async () => ((await open('/api/me')).json().servers as { id: string }[]).map((one) => one.id);
  return { cookies, open, start, signIn, servers };
}

/** The bot in three servers, of which the person is in two. */
async function threeServers(t: TestContext) {
  const running = await begin(t);
  const { discord } = running;
  discord.invite(second);
  discord.invite(theirs);
  discord.intercept = ({ path }) => (path.startsWith(`/guilds/${theirs}/members/${discord.moderator}`) ? { status: 404, body: { code: 10007, message: 'Unknown Member' } } : null);
  return running;
}

test('S10.1 after signing in, a person sees exactly the servers that both they and the bot are in, and an Invite link', async (t) => {
  const running = await threeServers(t);
  const { discord } = running;
  const person = browser(running);
  const asked = await person.start();
  assert.equal(asked.origin + asked.pathname, 'https://discord.com/oauth2/authorize');
  assert.deepEqual([asked.searchParams.get('client_id'), asked.searchParams.get('scope'), asked.searchParams.get('redirect_uri')], ['900', 'identify guilds', 'http://localhost:8080/auth/callback']);

  const done = await person.signIn(discord.moderator, [discord.guildId, second, botless]);
  assert.equal(done.status, 303);
  assert.equal(done.headers.get('location'), 'http://localhost:8080/');
  assert.match(done.headers.getSetCookie().join('\n'), /^session=[\w-]{43}; Path=\/; Max-Age=604800; HttpOnly; SameSite=Lax$/m);
  // The state is spent with the sign-in.
  assert.equal(person.cookies.has('sign-in'), false);
  const me = (await person.open('/api/me')).json();
  assert.equal(me.userId, discord.moderator);
  assert.deepEqual(me.servers.map((one: { id: string; name: string }) => [one.id, one.name]), [[discord.guildId, 'Server'], [second, 'Server']]);
  const invite = new URL(me.inviteLink);
  assert.deepEqual([invite.pathname, invite.searchParams.get('client_id'), invite.searchParams.get('permissions')], ['/oauth2/authorize', '900', '17180994576']);
  const traded = discord.requests.find((r) => r.path === '/oauth2/token')?.body as Record<string, string>;
  assert.equal(traded.redirect_uri, 'http://localhost:8080/auth/callback');
});

test('S10.2 a sign-in returned with a wrong or missing state starts no session and shows that it did not work', async (t) => {
  const running = await begin(t);
  const { discord } = running;
  discord.signIns.set('good', { userId: discord.moderator, guildIds: [discord.guildId] });
  const person = browser(running);
  const state = (await person.start()).searchParams.get('state');
  const failed = async (query: string, from = person) => {
    const answer = await from.open(`/auth/callback?${query}`);
    assert.equal(answer.status, 400);
    assert.match(answer.text, /Sign-in didn&#39;t work, try again/);
    assert.doesNotMatch(answer.headers.getSetCookie().join('\n'), /^session=[^;]/m);
    assert.equal((await from.open('/api/me')).status, 401);
  };
  await failed('code=good&state=other');
  await person.start();
  await failed('code=good');
  // Somebody else's address, opened in a browser that began no sign-in.
  await failed(`code=good&state=${state}`, browser(running));
  assert.equal(discord.requests.filter((r) => r.path === '/oauth2/token').length, 0);

  const refused = (await person.start()).searchParams.get('state');
  await failed(`error=access_denied&state=${refused}`);
  // Without a code there is nothing to ask Discord.
  assert.equal(discord.requests.filter((r) => r.path === '/oauth2/token').length, 0);
  const unknown = (await person.start()).searchParams.get('state');
  await failed(`code=never-given&state=${unknown}`);
});

test('S10.3 a server the person is not in answers like one that does not exist', async (t) => {
  const running = await threeServers(t);
  const person = browser(running);
  await person.signIn(running.discord.moderator, [running.discord.guildId, botless]);
  const lookups = () => running.discord.requests.filter((r) => r.path.includes('/members/')).length;
  const before = lookups();
  const answers = await Promise.all([theirs, second, botless, '555', 'abc', '0'].map((id) => person.open(`/api/servers/${id}`)));
  for (const answer of answers) assert.deepEqual([answer.status, answer.text], [404, answers[0]?.text]);
  // Nobody makes the bot ask Discord about a server they were not in when they signed in.
  assert.equal(lookups(), before);
  assert.equal((await person.open(`/api/servers/${running.discord.guildId}`)).status, 200);
  // In the list at sign-in, and no longer a member by now.
  await person.signIn(running.discord.moderator, [theirs]);
  const left = await person.open(`/api/servers/${theirs}`);
  assert.deepEqual([left.status, left.text], [404, answers[0]?.text]);
});

test('a person sees of a server only the channels they could see in Discord', async (t) => {
  const running = await begin(t);
  const { discord } = running;
  const hidden = discord.addChannel('staff-room', { overwrites: [{ id: discord.guildId, type: 0, allow: '0', deny: String(1n << 10n) }, { id: discord.moderatorRole, type: 0, allow: String(1n << 10n), deny: '0' }] });
  const seen = async (user: Snowflake) => {
    const person = browser(running);
    await person.signIn(user);
    return (await person.open(`/api/servers/${discord.guildId}`)).json() as { name: string; channels: { id: string }[]; roles: { name: string }[]; may: string[] };
  };
  const moderator = await seen(discord.moderator);
  const member = await seen(discord.member);
  assert.ok(moderator.channels.some((c) => c.id === hidden.id));
  assert.ok(!member.channels.some((c) => c.id === hidden.id));
  assert.ok(member.channels.some((c) => c.id === discord.channelId));
  // A channel can be open inside a category that is not: then the answer says nothing of that category.
  const secrets = discord.addChannel('secrets', { type: 4, overwrites: hidden.overwrites });
  const inside = discord.addChannel('open-inside', { parentId: secrets.id });
  const parentFor = async (user: Snowflake) => {
    const answered = await seen(user);
    return (answered.channels as { id: string; parentId: string | null }[]).find((c) => c.id === inside.id)?.parentId;
  };
  await until('the new channels', async () => (await parentFor(discord.moderator)) === secrets.id);
  assert.equal(await parentFor(discord.member), null);
  assert.ok(!JSON.stringify(await seen(discord.member)).includes(secrets.id));
  assert.deepEqual(moderator.roles.map((r) => r.name), ['Helper', 'Moderator']);
  assert.deepEqual([moderator.may, member.may], [['clearInPlace', 'deleteThreads'], []]);
});

/** Keeps Discord from answering what `path` picks, until released. */
function holding({ discord }: Running, path: (path: string) => boolean): () => void {
  let release = () => {};
  const held = new Promise<null>((resolve) => { release = () => resolve(null); });
  discord.intercept = (seen) => (path(seen.path) ? held : null);
  return () => release();
}

test('a flood of sign-ins cannot keep Discord busy: few are under way at once, few start a second, the rest are turned away at once', async (t) => {
  const running = await begin(t);
  const { discord } = running;
  const exchanges = () => discord.requests.filter((r) => r.path === '/oauth2/token').length;
  // Nobody has to be signed in for this: a made-up cookie that says what the address says is accepted.
  const forged = Buffer.from(JSON.stringify(['x', '/'])).toString('base64url');
  let turnedAway = 0;
  const send = async () => {
    const answer = await fetch(`${running.address()}/auth/callback?code=junk&state=x`, { redirect: 'manual', headers: { cookie: `sign-in=${forged}` } });
    if (answer.status === 429) turnedAway += 1;
    return { status: answer.status, text: await answer.text() };
  };
  const started = performance.now();
  const release = holding(running, (path) => path === '/oauth2/token');
  const atOnce = Array.from({ length: 30 }, send);
  await until('all but four turned away', () => turnedAway === 26);
  release();
  const answers = await Promise.all(atOnce);
  // Only the four that were let in ever reached Discord.
  assert.equal(exchanges(), 4);
  assert.match(answers.find((one) => one.status === 429)?.text ?? '', /Try again in a moment/);
  // One after another now: after a first burst only one more starts each second.
  turnedAway = 0;
  for (let at = 0; at < 60; at += 1) await send();
  const most = 20 + Math.ceil((performance.now() - started) / 1000);
  assert.ok(exchanges() >= 20 && exchanges() <= most, `${exchanges()} exchanges, at most ${most} expected`);
  assert.ok(turnedAway > 0);
});

test('a signed-in person cannot keep Discord busy either: of many questions at once, most are turned away', async (t) => {
  const running = await begin(t);
  const person = browser(running);
  await person.signIn();
  let turnedAway = 0;
  const release = holding(running, (path) => path.includes('/members/'));
  const atOnce = Array.from({ length: 20 }, async () => {
    const answer = await person.open(`/api/servers/${running.discord.guildId}`);
    if (answer.status === 429) turnedAway += 1;
    return answer;
  });
  await until('all but eight turned away', () => turnedAway === 12);
  release();
  const answers = await Promise.all(atOnce);
  assert.equal(answers.filter((one) => one.status === 200).length, 8);
  assert.equal(answers.find((one) => one.status === 429)?.json().code, 'tooMany');
});

test('a list of many servers counts for as many questions as it has servers', async (t) => {
  const running = await begin(t);
  const { discord } = running;
  const others = Array.from({ length: 9 }, (_, at) => String(200 + at) as Snowflake);
  for (const id of others) discord.invite(id);
  const person = browser(running);
  await person.signIn(discord.moderator, [discord.guildId, ...others]);
  await until('ten servers', async () => (await person.servers()).length === 10);
  const started = performance.now();
  const statuses: number[] = [];
  for (let at = 0; at < 20; at += 1) statuses.push((await person.open('/api/me')).status);
  const listed = statuses.filter((status) => status === 200).length;
  // Ten servers each time, a hundred in a burst, and ten more each second.
  assert.ok(listed >= 8 && listed <= 10 + Math.ceil((performance.now() - started) / 1000), `${listed} lists`);
  assert.ok(statuses.includes(429));
});

test('over https the cookies are Secure and tied to the dashboard\'s own host, and a path in its address is kept', async (t) => {
  const running = await begin(t, {}, { second: 5 }, { publicUrl: 'https://bot.example.com/discord' });
  const { discord } = running;
  const person = browser(running);
  const asked = await person.start();
  assert.equal(asked.searchParams.get('redirect_uri'), 'https://bot.example.com/discord/auth/callback');
  const done = await person.signIn();
  assert.equal(done.headers.get('location'), 'https://bot.example.com/discord/');
  assert.match(done.headers.getSetCookie().join('\n'), /^__Host-session=[\w-]{43}; Path=\/; Max-Age=604800; HttpOnly; SameSite=Lax; Secure$/m);
  assert.match((await person.open('/')).text, /<base href="\/discord\/">/);
  assert.equal((await person.open('/api/me')).status, 200);
  // A cookie without the prefix, as a neighbouring website could set, is not looked at.
  person.cookies.set('session', person.cookies.get('__Host-session') ?? '');
  person.cookies.delete('__Host-session');
  assert.equal((await person.open('/api/me')).status, 401);
  assert.ok(discord.signInTokens.length > 0);
});

test('a sign-in that cannot be finished says so, and the log names the client secret when Discord refuses it', async (t) => {
  const running = await begin(t);
  const { discord, logged } = running;
  const person = browser(running);
  const failed = async () => {
    const answer = await person.signIn();
    assert.match(answer.text, /Sign-in didn&#39;t work, try again/);
    return answer.status;
  };
  discord.clientSecret = 'changed';
  assert.equal(await failed(), 400);
  assert.match(logged.join('\n'), /"reason":"clientSecretRefused"/);
  discord.intercept = ({ path }) => (path === '/oauth2/token' ? { status: 503, body: {} } : null);
  const sent = () => discord.requests.filter((r) => r.path === '/oauth2/token').length;
  const before = sent();
  assert.equal(await failed(), 503);
  // A code works once, so it is never sent again.
  assert.equal(sent(), before + 1);
  discord.intercept = () => null;
  assert.equal((await person.open('/api/me')).status, 401);
});

test('S10.4 rights taken away in Discord are gone at the next request, without signing out', async (t) => {
  const running = await begin(t);
  const { discord } = running;
  const person = browser(running);
  await person.signIn();
  const server = () => person.open(`/api/servers/${discord.guildId}`);
  assert.deepEqual((await server()).json().may, ['clearInPlace', 'deleteThreads']);
  discord.memberRoles.set(discord.moderator, []);
  assert.deepEqual((await server()).json().may, []);
  discord.memberRoles.delete(discord.moderator);
  assert.equal((await server()).status, 404);
  assert.deepEqual(await person.servers(), []);
});

test('S10.5 a change from another website is refused, and a return address there leads to the start page', async (t) => {
  const running = await begin(t);
  const person = browser(running);
  await person.signIn();
  for (const origin of ['https://evil.example', 'http://localhost:9999', 'null', undefined]) {
    const answer = await person.open('/auth/sign-out', { method: 'POST', headers: origin === undefined ? {} : { origin } });
    assert.deepEqual([answer.status, answer.json().code], [403, 'wrongOrigin']);
  }
  assert.equal((await person.open('/api/me')).status, 200);

  const after = async (returnTo: string) => (await person.signIn(running.discord.moderator, [running.discord.guildId], returnTo)).headers.get('location');
  for (const elsewhere of ['https://evil.example/', '//evil.example', '/\\evil.example', 'javascript:alert(1)', 'evil.example', '/a b', '']) assert.equal(await after(elsewhere), 'http://localhost:8080/', elsewhere);
  assert.equal(await after('/#/servers/100'), 'http://localhost:8080/#/servers/100');
});

test('S10.6 neither the session token nor a Discord sign-in token is saved, and no secret is logged', async (t) => {
  const running = await begin(t);
  const { discord, folder, logged, stop } = running;
  const person = browser(running);
  await person.signIn();
  const session = person.cookies.get('session') ?? '';
  await person.servers();
  // A sign-in that Discord refuses, so that something is logged about one.
  const state = (await person.start()).searchParams.get('state');
  await person.open(`/auth/callback?code=never-given&state=${state}`);
  await stop();
  const saved = readdirSync(folder.path, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name), 'latin1')).join('');
  assert.ok(saved.includes(discord.moderator));
  const [token = ''] = discord.signInTokens;
  assert.ok(session.length > 0 && token.length > 0);
  for (const secret of [session, token, `again-${token}`, 'Secret Name']) assert.ok(!saved.includes(secret), `saved: ${secret}`);
  const log = logged.join('\n');
  assert.match(log, /signIn\.failed/);
  for (const secret of [session, token, discord.clientSecret, 'never-given', 'Secret Name']) assert.ok(!log.includes(secret), `logged: ${secret}`);
});

test('S10.7 a session ends after 7 days and at sign-out', async (t) => {
  let now = Date.now();
  const running = await begin(t, {}, { second: 5 }, {}, { now: () => now as Millis });
  const person = browser(running);
  await person.signIn();
  now += 7 * day - 1;
  assert.equal((await person.open('/api/me')).status, 200);
  now += 1;
  const ended = await person.open('/api/me');
  assert.deepEqual([ended.status, ended.json().code], [401, 'noSession']);

  await person.signIn();
  // Sessions that have ended are not left in the database.
  const database = new DatabaseSync(join(running.folder.path, 'bot.sqlite'), { readOnly: true });
  assert.equal(database.prepare('SELECT count(*) AS n FROM dashboard_session').get()?.n, 1);
  database.close();
  const kept = person.cookies.get('session') ?? '';
  assert.equal((await person.open('/auth/sign-out', { method: 'POST', headers: { origin: 'http://localhost:8080' } })).status, 204);
  assert.equal(person.cookies.has('session'), false);
  // Whoever kept a copy of the token gets no further with it.
  person.cookies.set('session', kept);
  assert.equal((await person.open('/api/me')).status, 401);
  assert.equal((await person.open(`/api/servers/${running.discord.guildId}`)).status, 401);
});

test('S10.8 being the operator gives no access to a server', async (t) => {
  const running = await begin(t);
  // Whoever set the bot up: the application is theirs, and they are a member of no server.
  const person = browser(running);
  await person.signIn('900' as Snowflake, [running.discord.guildId]);
  assert.deepEqual(await person.servers(), []);
  assert.equal((await person.open(`/api/servers/${running.discord.guildId}`)).status, 404);
});

test('no page can be framed, kept or made to run anything from elsewhere', async (t) => {
  const running = await begin(t, {}, { second: 5 }, { sourceUrl: 'https://example.com/a?b=1&c="><i>' });
  const person = browser(running);
  await person.signIn();
  for (const path of ['/', '/api/me', '/dashboard.js']) {
    const { headers } = await person.open(path);
    assert.match(headers.get('content-security-policy') ?? '', /default-src 'self'.*frame-ancestors 'none'/, path);
    assert.deepEqual([headers.get('cache-control'), headers.get('x-content-type-options'), headers.get('referrer-policy')], ['no-store', 'nosniff', 'same-origin'], path);
  }
  // Whatever the address of the source holds, on the page it is only an address.
  assert.doesNotMatch((await person.open('/')).text, /<i>/);
});

test('while Discord cannot be reached the dashboard says so instead of saying there are no servers', async (t) => {
  const running = await begin(t);
  const person = browser(running);
  await person.signIn();
  running.discord.offline = true;
  await until('the loss to show', async () => (await person.open('/healthz')).json().connection === 'reconnecting');
  for (const path of ['/api/me', `/api/servers/${running.discord.guildId}`]) {
    const answer = await person.open(path);
    assert.deepEqual([answer.status, answer.json().code], [503, 'unavailable'], path);
  }
});

test('S10.9 every page links to the source', async (t) => {
  const running = await begin(t);
  const person = browser(running);
  const linked = /<footer><a href="https:\/\/example\.com\/source"/;
  for (const path of ['/', '/auth/callback?code=x&state=y']) assert.match((await person.open(path)).text, linked, path);
  assert.deepEqual((await person.open('/api/about')).json().sourceUrl, 'https://example.com/source');
  for (const [path, type] of [['/dashboard.js', 'text/javascript'], ['/dashboard.css', 'text/css']] as const) {
    const asset = await person.open(path);
    assert.deepEqual([asset.status, asset.headers.get('content-type')], [200, `${type}; charset=utf-8`]);
  }
  assert.equal((await person.open('/healthz')).status, 200);
  for (const path of ['/nothing', '//healthz', '/static/page.html', '/constructor']) assert.equal((await person.open(path)).status, 404, path);
});
