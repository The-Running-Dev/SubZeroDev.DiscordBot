import type { Log } from '../core/index.ts';
import { startBot } from './index.ts';

const log: Log = (level, event, fields = {}) => {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), level, event, ...fields })}\n`);
};

const token = process.env.DISCORD_TOKEN?.trim();
if (!token) {
  log('error', 'settings.missing', { setting: 'DISCORD_TOKEN' });
  process.exitCode = 1;
} else {
  const started = await startBot({ token, dataDirectory: process.env.DATA_DIR || '/data' }, log);
  if (started.ok) {
    const stop = (): void => {
      log('info', 'app.stopping');
      // A connection that was still being made would otherwise keep the program running.
      void started.value.stop().then(() => process.exit());
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } else {
    log('error', 'app.notStarted', { module: started.error.module, reason: started.error.code });
    process.exitCode = 1;
  }
}
