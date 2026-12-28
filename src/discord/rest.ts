import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import { DefaultRestOptions, DiscordAPIError, HTTPError, RateLimitError, REST, type RESTOptions, type RequestData, type RouteLike } from '@discordjs/rest';
import { fail, type Log, type Millis, ok, type Result } from '../core/index.ts';
import { createTurns, type Lane, type Turn } from './lanes.ts';
import { type Origin, Refusals } from './refusals.ts';
import type { DiscordError } from './views.ts';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
/**
 * Once `halt` aborts, a request neither waits for its turn nor is sent again. With `once` it is never sent again, not even when
 * Discord asked to wait. Without an `origin` it is the bot's own, such as the one that opens the connection.
 */
interface Sending {
  repeatable?: boolean; once?: boolean; halt?: AbortSignal | undefined; origin?: Origin;
  /** Asked once the request has its turn, so that nothing waits between the answer and the request. False holds it back. */
  stillWanted?: (() => Promise<boolean>) | undefined;
}
export type Send = <T>(method: Method, route: RouteLike, options?: RequestData & Sending) => Promise<Result<T, DiscordError>>;
/** Only tests wait less. `second` is a little more than one, because requests do not all take equally long to reach Discord. */
export interface Limits { second: number; refusals: number }
export const usualLimits: Limits = { second: 1050, refusals: 10 * 60_000 };

const missingAccess = 50001;
const missingPermissions = 50013;
const attempts = 3;
const own: Origin = { guild: null, lane: 'interactive' };

/** Thrown in place of sending a request that has become pointless or forbidden while it waited. */
class HeldBack extends Error {}
/** A 429 marked as shared is not this bot's doing. */
const isRefusal = (status: number, scope: string | null): boolean => status === 401 || status === 403 || (status === 429 && scope !== 'shared');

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
  health(): RequestHealth;
  /** From now on nothing waits for its turn and nothing is sent again, and after a few seconds no answer is waited for. */
  stop(): void;
}

export interface RestParts {
  token: string; api?: string | undefined; log: Log; limits?: Partial<Limits> | undefined;
  onBadToken?: () => void;
  /** Called with the time of Discord's clock, to the second, for every answer that tells it. */
  onTime?: (time: number) => void;
  serverTime?: () => number;
  /** How a request goes out; only tests give another way. */
  makeRequest?: RESTOptions['makeRequest'];
}

/** What the requests have run into since startup, and what waits now. */
export interface RequestHealth { rateLimitWaits: number; refusals: number; waiting: Record<Lane, number> }

export function createRest({ token, api, log, limits, onBadToken = () => {}, onTime = () => {}, serverTime = Date.now, makeRequest = DefaultRestOptions.makeRequest }: RestParts): Requests {
  const { second, refusals: refusalWindow } = { ...usualLimits, ...limits };
  let refused = false;
  let rateLimitWaits = 0;
  let refusedRequests = 0;
  const takeTurn = createTurns(second);
  const refusals = new Refusals(refusalWindow);
  /** A request can wait inside the library behind another. This tells whose it is once it really goes out. */
  const current = new AsyncLocalStorage<{ turn: Turn; origin: Origin }>();
  const rest = new REST({
    version: '10',
    // The library repeats nothing, because a repeated post could appear twice; reads and deletes are repeated here.
    retries: 0,
    // Its waits on "too many requests" cannot be ended early, so they are done here too. It alone asks for this one address.
    rejectOnRateLimit: ({ route }) => route !== '/gateway/bot',
    async makeRequest(url, init) {
      const { turn, origin } = current.getStore() ?? { turn: null, origin: own };
      if (turn !== null && (refused || refusals.pausedUntil(origin, performance.now()) !== null)) throw new HeldBack();
      turn?.sent();
      const answering = makeRequest(url, init);
      // Up to 50 requests are let go together. The last of them really goes out later than the first, and only then does its second begin.
      setImmediate(() => turn?.sent());
      const answer = await answering;
      const time = Date.parse(answer.headers.get('date') ?? '');
      if (!Number.isNaN(time)) onTime(time);
      const isRefused = isRefusal(answer.status, answer.headers.get('x-ratelimit-scope'));
      if (isRefused) refusedRequests += 1;
      if (isRefused && refusals.count(origin, performance.now())) {
        log('warn', 'discord.refusalsPaused', { guildId: origin.guild, minutes: refusalWindow / 60_000 });
      }
      return answer;
    },
    ...(api === undefined ? {} : { api }),
  }).setToken(token);
  const stopped = new AbortController();
  const underWay = new Set<AbortController>();

  /** The signal it passes on is aborted when there is no point in going on, because the bot stops or `halt` aborted. */
  async function whileWanted<T>(halt: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const either = new AbortController();
    const end = (): void => either.abort();
    if (stopped.signal.aborted || halt?.aborted) end();
    stopped.signal.addEventListener('abort', end);
    halt?.addEventListener('abort', end);
    try {
      return await work(either.signal);
    } finally {
      stopped.signal.removeEventListener('abort', end);
      halt?.removeEventListener('abort', end);
    }
  }
  /** Answers false when there is no point in going on. */
  const pause = (ms: number, halt: AbortSignal | undefined): Promise<boolean> => whileWanted(halt, async (signal) => {
    await wait(ms, undefined, { signal }).catch(() => undefined);
    return !signal.aborted;
  });
  /** The library never lets go of the signal it is given, so each request gets one of its own. */
  async function request(turn: Turn, origin: Origin, method: Method, route: RouteLike, options: RequestData): Promise<unknown> {
    const ending = new AbortController();
    underWay.add(ending);
    try {
      return await current.run({ turn, origin }, () => rest[method](route, { ...options, signal: ending.signal }));
    } finally {
      underWay.delete(ending);
      turn.done();
    }
  }

  const send: Send = async <T>(method: Method, route: RouteLike, { once = false, repeatable = !once && (method === 'get' || method === 'delete'), halt, origin = own, stillWanted, ...options }: RequestData & Sending = {}) => {
    let mayHaveHappened = false;
    /** Null when this request may go out. */
    function whyPaused(): DiscordError | null {
      const now = performance.now();
      const until = refusals.pausedUntil(origin, now);
      if (until === null) return null;
      if (mayHaveHappened) return { module: 'discord', code: 'unavailable', mayHaveHappened };
      return { module: 'discord', code: 'refusalsPaused', until: Math.ceil(serverTime() + until - now) as Millis };
    }
    for (let attempt = 1; ;) {
      if (refused) return fail({ module: 'discord', code: 'badToken' });
      const paused = whyPaused();
      if (paused) return fail(paused);
      const turn = await whileWanted(halt, (signal) => takeTurn(origin.guild, origin.lane, signal));
      if (typeof turn === 'string') return fail(turn === 'tooBusy' ? { module: 'discord', code: 'tooBusy' } : { module: 'discord', code: 'unavailable', mayHaveHappened });
      try {
        if (stillWanted && !(await stillWanted())) {
          turn.done();
          return fail({ module: 'discord', code: 'unavailable', mayHaveHappened });
        }
        return ok((await request(turn, origin, method, route, options)) as T);
      } catch (problem) {
        // The next round says why.
        if (problem instanceof HeldBack) continue;
        if (problem instanceof RateLimitError) {
          // Discord did nothing with this request, so it can always be sent again and counts as no attempt.
          const waitMs = Math.max(problem.timeToReset, problem.retryAfter, problem.sublimitTimeout);
          rateLimitWaits += 1;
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
    health: () => ({ rateLimitWaits, refusals: refusedRequests, waiting: takeTurn.waiting() }),
    stop() {
      if (stopped.signal.aborted) return;
      stopped.abort();
      setTimeout(() => {
        for (const ending of underWay) ending.abort();
      }, grace).unref();
      rest.clearHashSweeper();
      rest.clearHandlerSweeper();
    },
  };
}
