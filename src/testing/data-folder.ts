import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

/** A folder deleted after the test, once everything given to `closeFirst` has been closed. */
export function dataFolder(t: TestContext): { path: string; closeFirst: (close: () => void | Promise<void>) => void } {
  const path = mkdtempSync(join(tmpdir(), 'bot-test-'));
  const closing: (() => void | Promise<void>)[] = [];
  t.after(async () => {
    for (const close of closing.reverse()) await close();
    rmSync(path, { recursive: true, force: true, maxRetries: 5 });
  });
  return { path, closeFirst: (close) => closing.push(close) };
}
