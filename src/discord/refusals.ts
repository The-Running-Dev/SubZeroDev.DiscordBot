import type { GuildId } from '../core/index.ts';
import type { Lane } from './lanes.ts';

export type Purpose = 'clearing' | 'journal' | 'moderation' | 'welcome' | 'goodbye' | 'autoRoles' | 'selfRoles' | 'levels';
/** Whose request it is. `answer` marks the private answer to a command or a press. */
export interface Origin { guild: GuildId | null; lane: Lane; purpose?: Purpose; answer?: boolean }

const mostPerPurpose = 5;
const mostPerServer = 50;
/** Discord shuts a bot out for a while at 10,000. From the first number on, only commands and the dashboard go on; from the second, nothing. */
const mostInBackground = 5000;
const mostInTotal = 8000;

/**
 * Counts what Discord refused, because it shuts out a bot that keeps asking for what it may not have.
 * `window` is both how long a refusal counts and how long a server then has to wait, in milliseconds; so is every `now`.
 */
export class Refusals {
  readonly #window: number;
  readonly #total: number[] = [];
  readonly #counts = new Map<string, number[]>();
  readonly #pauses = new Map<string, number>();

  constructor(window: number) {
    this.#window = window;
  }

  /** Answers true when this one is the last that its server may have for a while. */
  count(origin: Origin, now: number): boolean {
    this.#forget(this.#total, now);
    this.#total.push(now);
    const { guild, purpose } = origin;
    if (guild === null) return false;
    const paused = this.#until(guild, now);
    if (origin.answer && paused !== null) this.#pauses.set(`${guild} answers`, paused);
    if (purpose !== undefined) this.#add(`${guild} ${purpose}`, mostPerPurpose, now);
    return this.#add(guild, mostPerServer, now);
  }

  /** Until when no such request may go out; null when it may. */
  pausedUntil({ guild, lane, purpose, answer }: Origin, now: number): number | null {
    this.#forget(this.#total, now);
    const most = lane === 'interactive' ? mostInTotal : mostInBackground;
    const oldest = this.#total[this.#total.length - most];
    if (oldest !== undefined) return oldest + this.#window;
    if (guild === null) return null;
    // Whoever uses a command in a paused server is still told why it does not work, unless even that is refused.
    if (answer) return this.#until(`${guild} answers`, now);
    return this.#until(guild, now) ?? (lane === 'events' ? this.#until(`${guild} ${purpose}`, now) : null);
  }

  #until(key: string, now: number): number | null {
    const until = this.#pauses.get(key);
    if (until !== undefined && until > now) return until;
    this.#pauses.delete(key);
    return null;
  }

  /** Those that come in during a pause were on their way before it, and count no more. */
  #add(key: string, most: number, now: number): boolean {
    if (this.#until(key, now) !== null) return false;
    const times = this.#counts.get(key) ?? [];
    this.#forget(times, now);
    times.push(now);
    this.#counts.set(key, times);
    if (times.length < most) return false;
    this.#counts.delete(key);
    this.#pauses.set(key, now + this.#window);
    return true;
  }

  #forget(times: number[], now: number): void {
    const kept = times.findIndex((at) => at > now - this.#window);
    times.splice(0, kept === -1 ? times.length : kept);
  }
}
