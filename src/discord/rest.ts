import { setTimeout as wait } from 'node:timers/promises';
import { DiscordAPIError, HTTPError, REST, type RequestData, type RouteLike } from '@discordjs/rest';
import { fail, type Log, ok, type Result } from '../core/index.ts';
import type { DiscordError } from './views.ts';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
/** Once `halt` aborts, a failed request is not sent again. */
interface Repeating { repeatable?: boolean; halt?: AbortSignal | undefined }
export type Send = <T>(method: Method, route: RouteLike, options?: RequestData & Repeating) => Promise<Result<T, DiscordError>>;

const missingAccess = 50001;
const missingPermissions = 50013;
const attempts = 3;

function networkFailure(problem: unknown): boolean {
  // A SyntaxError is an answer cut short on the way.
  if (problem instanceof HTTPError || problem instanceof SyntaxError) return true;
  if (!(problem instanceof Error)) return false;
  const code = 'code' in problem && typeof problem.code === 'string' ? problem.code : '';
  return problem.name === 'AbortError' || problem.name === 'TimeoutError' || /^(UND_ERR_|EAI_|E[A-Z]+$)/.test(code);
}

/** Never passes on the library's own error: it holds the address, which for an interaction contains a secret. */
function describe(problem: unknown, method: Method): DiscordError {
  if (problem instanceof DiscordAPIError) {
    const code = typeof problem.code === 'number' ? problem.code : 0;
    if (problem.status === 401) return { module: 'discord', code: 'badToken' };
    if (code === missingAccess || code === missingPermissions) return { module: 'discord', code: 'forbidden' };
    if (problem.status === 404) return { module: 'discord', code: 'notFound', discordCode: code || problem.status };
    return { module: 'discord', code: 'rejected', discordCode: code || problem.status };
  }
  if (networkFailure(problem)) return { module: 'discord', code: 'unavailable', mayHaveHappened: method !== 'get' };
  throw new Error(`unexpected failure in a ${method} request: ${problem instanceof Error ? problem.name : typeof problem}`);
}

export function createRest(token: string, api: string | undefined, log: Log): { rest: REST; send: Send } {
  // The library waits as long as Discord asks on "too many requests". It repeats nothing else, because a repeated
  // post could appear twice; reads and deletes are repeated here.
  const rest = new REST({ version: '10', retries: 0, ...(api === undefined ? {} : { api }) }).setToken(token);
  rest.on('rateLimited', (info) => log('info', 'discord.rateLimited', { method: info.method, waitMs: info.timeToReset, global: info.global }));
  let refused = false;

  const send: Send = async <T>(method: Method, route: RouteLike, { repeatable = method === 'get' || method === 'delete', halt, ...options }: RequestData & Repeating = {}) => {
    for (let attempt = 1; ; attempt += 1) {
      if (refused) return fail({ module: 'discord', code: 'badToken' });
      try {
        return ok((await rest[method](route, options)) as T);
      } catch (problem) {
        const error = describe(problem, method);
        if (error.code === 'badToken' && options.auth !== false) refused = true;
        if (error.code !== 'unavailable' || !repeatable || attempt === attempts) return fail(error);
        await wait(250 * 2 ** attempt, undefined, halt && { signal: halt }).catch(() => undefined);
        if (halt?.aborted) return fail(error);
      }
    }
  };
  return { rest, send };
}
