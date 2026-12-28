import type { GuildId } from '../core/index.ts';

/** Commands and the dashboard, automatic work, clears. An earlier lane always goes first. */
export const lanes = ['interactive', 'events', 'background'] as const;
export type Lane = (typeof lanes)[number];

/** Requests that may go out in one second. Discord allows a bot 50; the 20 that clears leave are for the other lanes. */
const mostInTotal = 50;
const mostInBackground = 30;
/** Automatic requests that may wait per server. */
const mostEventsWaiting = 500;

/** The right to send one request. It counts from when it is given until a second after the request went out. */
export interface Turn {
  /** Call it at the moment the request goes out. */
  sent(): void;
  /** Call it when all is over. Frees the turn at once if the request never went out. */
  done(): void;
}
export type NoTurn = 'gaveUp' | 'tooBusy';
/** Answers `gaveUp` when `signal` is aborted and no turn is free. */
export type TakeTurn = (guild: GuildId | null, lane: Lane, signal: AbortSignal) => Promise<Turn | NoTurn>;

interface Slot { lane: Lane; sentAt: number | null }
interface Waiter { resolve(answer: Turn | NoTurn): void; signal: AbortSignal; gaveUp(): void }
type Line = Map<GuildId | null, Waiter[]>;

/** `second` is how long a sent request counts, in milliseconds. */
export function createTurns(second: number): TakeTurn & { waiting(): Record<Lane, number> } {
  const slots = new Set<Slot>();
  const waiting: Record<Lane, Line> = { interactive: new Map(), events: new Map(), background: new Map() };
  let timer: NodeJS.Timeout | null = null;

  function hasRoom(lane: Lane): boolean {
    if (slots.size >= mostInTotal) return false;
    return lane !== 'background' || [...slots].filter((s) => s.lane === 'background').length < mostInBackground;
  }
  function give(lane: Lane): Turn {
    const slot: Slot = { lane, sentAt: null };
    slots.add(slot);
    return {
      sent() {
        slot.sentAt = performance.now();
      },
      done() {
        if (slot.sentAt === null) slots.delete(slot);
        handOut();
      },
    };
  }
  /** Takes the server at the front, which goes to the back if it wants more. */
  function next(line: Line): Waiter | undefined {
    for (const [guild, waiters] of line) {
      const waiter = waiters.shift();
      line.delete(guild);
      if (waiters.length > 0) line.set(guild, waiters);
      return waiter;
    }
    return undefined;
  }
  function handOut(): void {
    const now = performance.now();
    for (const slot of slots) if (slot.sentAt !== null && now - slot.sentAt >= second) slots.delete(slot);
    for (const lane of lanes) {
      while (waiting[lane].size > 0 && hasRoom(lane)) {
        const waiter = next(waiting[lane]);
        waiter?.signal.removeEventListener('abort', waiter.gaveUp);
        waiter?.resolve(give(lane));
      }
    }
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (lanes.every((lane) => waiting[lane].size === 0)) return;
    const sent = [...slots].flatMap((s) => (s.sentAt === null ? [] : [s.sentAt]));
    // Without one that was sent, `done` of a turn still in use comes back here.
    if (sent.length > 0) timer = setTimeout(handOut, Math.max(1, Math.min(...sent) + second - now));
  }

  const count = (lane: Lane): number => [...waiting[lane].values()].reduce((sum, waiters) => sum + waiters.length, 0);
  const take: TakeTurn = (guild, lane, signal) => new Promise((resolve) => {
    const line = waiting[lane];
    const waiters = line.get(guild) ?? [];
    if (lane === 'events' && waiters.length >= mostEventsWaiting) {
      resolve('tooBusy');
      return;
    }
    const waiter: Waiter = {
      resolve, signal,
      gaveUp() {
        const left = (line.get(guild) ?? []).filter((w) => w !== waiter);
        if (left.length > 0) line.set(guild, left);
        else line.delete(guild);
        resolve('gaveUp');
        // When nobody waits any more, neither does the timer.
        handOut();
      },
    };
    signal.addEventListener('abort', waiter.gaveUp, { once: true });
    line.set(guild, [...waiters, waiter]);
    handOut();
    if (signal.aborted && line.get(guild)?.includes(waiter)) waiter.gaveUp();
  });
  return Object.assign(take, { waiting: () => ({ interactive: count('interactive'), events: count('events'), background: count('background') }) });
}
