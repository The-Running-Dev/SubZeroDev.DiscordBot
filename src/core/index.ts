import { randomBytes } from 'node:crypto';

export type Snowflake = string & { readonly brand: 'Snowflake' };
export type GuildId = Snowflake;
export type ChannelId = Snowflake;
export type UserId = Snowflake;
export type RoleId = Snowflake;
export type MessageId = Snowflake;
export type EntityId = string & { readonly brand: 'EntityId' };
/** Milliseconds since 1970, UTC. */
export type Millis = number & { readonly brand: 'Millis' };

/** Every error names the module it came from and what went wrong there. */
export interface AppError { readonly module: string; readonly code: string }
export type Result<T, E extends AppError> = { ok: true; value: T } | { ok: false; error: E };

export const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value });
export const fail = <E extends AppError>(error: E): { ok: false; error: E } => ({ ok: false, error });

export interface Actor { readonly guildId: GuildId; readonly userId: UserId; readonly via: 'command' | 'dashboard' }

/** Fields must never hold message text, a member's name or a token. */
export type Log = (level: 'info' | 'warn' | 'error', event: string, fields?: Record<string, string | number | boolean | null>) => void;

export interface Page<T> { items: T[]; next: string | null }
/** `after` is the `next` of the page before. `limit` is 1 to 100, 50 when left out. */
export interface PageRequest { after?: string; limit?: number }

const discordEpoch = 1_420_070_400_000n;
const largestId = 2n ** 64n - 1n;

export function parseSnowflake(text: string): Snowflake | null {
  return /^(0|[1-9]\d{0,19})$/.test(text) && BigInt(text) <= largestId ? (text as Snowflake) : null;
}

export function compareSnowflakes(a: Snowflake, b: Snowflake): -1 | 0 | 1 {
  if (a === b) return 0;
  return BigInt(a) < BigInt(b) ? -1 : 1;
}

/** The lowest ID Discord could give out in that millisecond. */
export function snowflakeAt(time: Millis): Snowflake {
  const since = BigInt(Math.trunc(time)) - discordEpoch;
  return (since <= 0n ? 0n : since << 22n).toString() as Snowflake;
}

export function timeOf(id: Snowflake): Millis {
  return Number((BigInt(id) >> 22n) + discordEpoch) as Millis;
}

/** Sorts by creation time; the random part cannot be guessed. */
export function newEntityId(now: Millis): EntityId {
  return (now.toString(36).padStart(9, '0') + randomBytes(10).toString('hex')) as EntityId;
}

export { inFlight } from './in-flight.ts';
