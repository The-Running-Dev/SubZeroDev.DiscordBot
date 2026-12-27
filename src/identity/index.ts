import { createHash, randomBytes } from 'node:crypto';
import { fail, type GuildId, type Log, type Millis, ok, type Result, type UserId } from '../core/index.ts';
import type { DiscordClient } from '../discord/index.ts';
import { isNotWritable, type Store, type Tx } from '../store/index.ts';

/** `guildIds` are all servers the person was in at sign-in. Which of them they may still see is asked anew each time. */
export interface Session { userId: UserId; guildIds: GuildId[]; expiresAt: Millis }
export type IdentityError = { module: 'identity' } & ({ code: 'stateMismatch' } | { code: 'declined' } | { code: 'unavailable' });

export interface Identity {
  /** `returnTo` accepts only paths on this dashboard. Only call once the bot knows its application ID. */
  beginSignIn(returnTo: string): { redirectTo: string; stateCookie: string };
  /** The Discord token is dropped before this returns. */
  completeSignIn(code: string, state: string, stateCookie: string): Promise<Result<{ token: string; session: Session; returnTo: string }, IdentityError>>;
  session(token: string): Session | null;
  signOut(token: string): void;
  eraseMember(tx: Tx, user: UserId): void;
}

export const sessionLasts = 7 * 24 * 60 * 60 * 1000;
/** Printable, without spaces and backslashes, and not the start of another website's address. */
const ownPath = /^\/(?!\/)[!-[\]-~]{0,500}$/;
const returnPath = (to: unknown): string => (typeof to === 'string' && ownPath.test(to) ? to : '/');
const random = (): string => randomBytes(32).toString('base64url');
/** A token is saved only like this, so that whoever reads the database cannot use it. */
const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex');

function readState(cookie: string): { state: unknown; returnTo: unknown } | null {
  try {
    const [state, returnTo] = JSON.parse(Buffer.from(cookie, 'base64url').toString()) as unknown[];
    return { state, returnTo };
  } catch {
    return null;
  }
}

export interface IdentityNeeds {
  discord: Pick<DiscordClient, 'applicationId' | 'signIn'>;
  store: Store;
  log: Log;
  publicUrl: string;
  clientSecret: string;
  now: () => Millis;
}

export function createIdentity({ discord, store, log, publicUrl, clientSecret, now }: IdentityNeeds): Identity {
  const redirectUri = `${publicUrl}/auth/callback`;
  const failed = (code: IdentityError['code']) => fail({ module: 'identity', code } as const);
  return {
    beginSignIn(returnTo) {
      const clientId = discord.applicationId();
      if (clientId === null) throw new Error('sign-in was begun before Discord told the bot its application ID');
      const state = random();
      const query = new URLSearchParams({ client_id: clientId, response_type: 'code', scope: 'identify guilds', redirect_uri: redirectUri, state });
      return { redirectTo: `https://discord.com/oauth2/authorize?${query}`, stateCookie: Buffer.from(JSON.stringify([state, returnPath(returnTo)])).toString('base64url') };
    },
    async completeSignIn(code, state, stateCookie) {
      const saved = readState(stateCookie);
      if (!saved || state === '' || saved.state !== state) return failed('stateMismatch');
      // Discord sends no code back when the person says no.
      if (code === '') return failed('declined');
      const signedIn = await discord.signIn({ code, redirectUri, clientSecret });
      if (!signedIn.ok) {
        // Not `badToken`: what Discord refused here is the client secret or the sign-in, not the bot's token.
        log('warn', 'signIn.failed', { reason: signedIn.error.code === 'badToken' ? 'clientSecretRefused' : signedIn.error.code });
        return failed(signedIn.error.code === 'unavailable' ? 'unavailable' : 'declined');
      }
      const token = random();
      const at = now();
      const session: Session = { ...signedIn.value, expiresAt: (at + sessionLasts) as Millis };
      try {
        store.transaction((tx) => {
          tx.sessions.removeExpired(at);
          tx.sessions.add(hashOf(token), session);
        });
      } catch (problem) {
        if (!isNotWritable(problem)) throw problem;
        log('error', 'signIn.notSaved', {});
        return failed('unavailable');
      }
      return ok({ token, session, returnTo: returnPath(saved.returnTo) });
    },
    session(token) {
      const session = store.transaction((tx) => tx.sessions.find(hashOf(token)));
      return session && session.expiresAt > now() ? session : null;
    },
    signOut(token) {
      store.transaction((tx) => tx.sessions.remove(hashOf(token)));
    },
    eraseMember(tx, user) {
      tx.sessions.removeUser(user);
    },
  };
}
