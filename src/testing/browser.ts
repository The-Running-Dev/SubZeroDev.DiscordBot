import assert from 'node:assert/strict';
import type { Snowflake } from '../core/index.ts';
import type { begin } from './bot.ts';

export type Running = Awaited<ReturnType<typeof begin>>;

/** Someone's browser: keeps cookies and follows nothing by itself. */
export function browser({ address, discord }: Running) {
  const cookies = new Map<string, string>();
  async function open(path: string, { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
    const sent = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const answer = await fetch(`${address()}${path}`, { method, redirect: 'manual', headers: { cookie: sent, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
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
