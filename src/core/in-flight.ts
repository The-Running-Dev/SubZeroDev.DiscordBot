import type { UserId } from './index.ts';

/** What is under way that will save something about a person, so that a deletion of their data can come after it. */
export function inFlight() {
  const running = new Map<UserId, Set<Promise<unknown>>>();
  return {
    /** Starts the work at once. */
    during<T>(users: readonly (UserId | null | undefined)[], work: () => Promise<T>): Promise<T> {
      const done = work();
      const ended: Promise<unknown> = done.then(() => {}, () => {});
      for (const user of users) {
        if (!user) continue;
        const set = running.get(user) ?? new Set<Promise<unknown>>();
        running.set(user, set.add(ended));
        void ended.then(() => {
          set.delete(ended);
          if (set.size === 0 && running.get(user) === set) running.delete(user);
        });
      }
      return done;
    },
    /** Null when nothing is under way about this person. */
    settling(user: UserId): Promise<unknown> | null {
      const set = running.get(user);
      return set ? Promise.all(set) : null;
    },
  };
}
