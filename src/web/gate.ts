/** How much asking of Discord one kind of request may cause: at once, in one burst, and after that each second. */
export interface Allowance { atOnce: number; burst: number; aSecond: number }

/**
 * Lets work that makes the bot ask Discord start only within an allowance. What it turns away waits nowhere: a line of
 * requests from the website would take the turns that clears and commands need.
 */
export function createGate({ atOnce, burst, aSecond }: Allowance) {
  let underWay = 0;
  let left = burst;
  let countedAt = performance.now();
  /** `cost` is about how many questions the work asks. Answers false, having done nothing, when there is no room. */
  return async (cost: number, work: () => Promise<void>): Promise<boolean> => {
    const now = performance.now();
    left = Math.min(burst, left + ((now - countedAt) / 1000) * aSecond);
    countedAt = now;
    // What costs more than a whole burst would otherwise never be let through.
    const spent = Math.min(Math.max(cost, 1), burst);
    if (underWay >= atOnce || left < spent) return false;
    underWay += 1;
    left -= spent;
    try {
      await work();
    } finally {
      underWay -= 1;
    }
    return true;
  };
}
