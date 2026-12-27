import { setTimeout as wait } from 'node:timers/promises';
import { DiscordAPIError, HTTPError, RateLimitError, REST, type RequestData, type RouteLike } from '@discordjs/rest';
import { fail, type Log, ok, type Result } from '../core/index.ts';
import type { DiscordError } from './views.ts';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
/** Once `halt` aborts, a failed request is not sent again. With `once` it never is, not even after a wait for its turn. */
interface Repeating { repeatable?: boolean; once?: boolean; halt?: AbortSignal | undefined }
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

/** How long requests that are on their way get to finish once the bot stops. */
const grace = 5000;

export interface Requests {
  rest: REST;
  send: Send;
  /** From now on nothing waits for its turn and nothing is sent again, and after a few seconds no answer is waited for. */
  stop(): void;
}

export function createRest({ token, api, log, onBadToken = () => {} }: { token: string; api?: string | undefined; log: Log; onBadToken?: () => void }): Requests {
  const rest = new REST({
    version: '10',
    // The library repeats nothing, because a repeated post could appear twice; reads and deletes are repeated here.
    retries: 0,
    // Its waits on "too many requests" cannot be ended early, so they are done here too. It alone asks for this one address.
    rejectOnRateLimit: ({ route }) => route !== '/gateway/bot',
    ...(api === undefined ? {} : { api }),
  }).setToken(token);
  const stopped = new AbortController();
  const underWay = new Set<AbortController>();
  let refused = false;

  /** Answers false when there is no point in going on, because the bot stops or `halt` aborted. */
  async function pause(ms: number, halt: AbortSignal | undefined): Promise<boolean> {
    if (stopped.signal.aborted || halt?.aborted) return false;
    const own = new AbortController();
    const end = (): void => own.abort();
    stopped.signal.addEventListener('abort', end);
    halt?.addEventListener('abort', end);
    await wait(ms, undefined, { signal: own.signal }).catch(() => undefined);
    stopped.signal.removeEventListener('abort', end);
    halt?.removeEventListener('abort', end);
    return !own.signal.aborted;
  }
  /** The library never lets go of the signal it is given, so each request gets one of its own. */
  async function request(method: Method, route: RouteLike, options: RequestData): Promise<unknown> {
    const own = new AbortController();
    underWay.add(own);
    try {
      return await rest[method](route, { ...options, signal: own.signal });
    } finally {
      underWay.delete(own);
    }
  }

  const send: Send = async <T>(method: Method, route: RouteLike, { once = false, repeatable = !once && (method === 'get' || method === 'delete'), halt, ...options }: RequestData & Repeating = {}) => {
    let mayHaveHappened = false;
    for (let attempt = 1; ;) {
      if (refused) return fail({ module: 'discord', code: 'badToken' });
      try {
        return ok((await request(method, route, options)) as T);
      } catch (problem) {
        if (problem instanceof RateLimitError) {
          // Discord did nothing with this request, so it can always be sent again and counts as no attempt.
          const waitMs = Math.max(problem.timeToReset, problem.retryAfter, problem.sublimitTimeout);
          log('info', 'discord.rateLimited', { method, waitMs, global: problem.global });
          if ((await pause(waitMs, halt)) && !once) continue;
          return fail({ module: 'discord', code: 'unavailable', mayHaveHappened });
        }
        const error = describe(problem, method);
        if (error.code === 'badToken' && options.auth !== false) {
          refused = true;
          onBadToken();
        }
        if (error.code !== 'unavailable' || !repeatable || attempt === attempts) return fail(error);
        mayHaveHappened ||= error.mayHaveHappened;
        if (!(await pause(250 * 2 ** attempt, halt))) return fail(error);
        attempt += 1;
      }
    }
  };
  return {
    rest, send,
    stop() {
      if (stopped.signal.aborted) return;
      stopped.abort();
      setTimeout(() => {
        for (const own of underWay) own.abort();
      }, grace).unref();
      rest.clearHashSweeper();
      rest.clearHandlerSweeper();
    },
  };
}
