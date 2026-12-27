import type { Log } from '../core/index.ts';
import { backUp } from '../store/index.ts';
import { explain } from './explain.ts';
import { startBot } from './index.ts';
import { dataDirectoryOf, dataDirectoryProblem, readSettings, type SettingProblem, version } from './settings.ts';

const log: Log = (level, event, fields = {}) => {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), level, event, ...fields })}\n`);
};
function report(problems: SettingProblem[]): void {
  for (const problem of problems) log('error', 'settings.wrong', { ...problem });
  process.exitCode = 1;
}

async function start(): Promise<void> {
  let stop: (() => Promise<void>) | null = null;
  const end = (): void => {
    log('info', 'app.stopping');
    // Nothing is lost by ending a start halfway: every save is whole or did not happen.
    // A connection that was still being made would otherwise keep the program running.
    void (stop?.() ?? Promise.resolve()).then(() => process.exit());
  };
  // Set before anything else: as the only program in a container it would otherwise not hear these at all.
  process.once('SIGINT', end);
  process.once('SIGTERM', end);

  const { settings, problems } = readSettings(process.env);
  if (settings === null) return report(problems);
  log('info', 'app.starting', { version });
  const started = await startBot(settings, log);
  if (started.ok) {
    stop = started.value.stop;
    return;
  }
  log('error', 'app.notStarted', { module: started.error.module, reason: started.error.code, ...explain(started.error, null) });
  process.exitCode = 1;
}

/** Tests the settings and starts nothing. */
function check(): void {
  const { problems } = readSettings(process.env);
  const folder = dataDirectoryProblem(dataDirectoryOf(process.env));
  const all = folder ? [...problems, folder] : problems;
  if (all.length > 0) report(all);
  else log('info', 'settings.good');
}

const backupProblems = {
  noDatabase: 'There is no database in the folder DATA_DIR names.',
  fileExists: 'There is a file with that name already. Choose another name.',
  damaged: 'The database is damaged, so no backup of it was made.',
  notWritable: 'The file cannot be written. Check that its folder exists, that the disk has room and that the bot may write there. In the container, give a path under /data.',
};
function backup(path: string): void {
  const saved = backUp(dataDirectoryOf(process.env), path);
  if (saved.ok) {
    log('info', 'backup.saved', { path });
    return;
  }
  log('error', 'backup.notSaved', { path, reason: saved.error.code, fix: backupProblems[saved.error.code] });
  process.exitCode = 1;
}

const [command = 'start', path, ...rest] = process.argv.slice(2);
if (command === 'start' && path === undefined) await start();
else if (command === 'check' && path === undefined) check();
else if (command === 'backup' && path !== undefined && rest.length === 0) backup(path);
else {
  log('error', 'app.unknownCommand', { fix: 'Use one of: start, check, backup <path of the new file>.' });
  process.exitCode = 2;
}
