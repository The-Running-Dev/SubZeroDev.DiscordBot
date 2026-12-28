import type { AppError } from '../core/index.ts';
import type { DiscordError } from '../discord/index.ts';
import type { StoreError } from '../store/index.ts';
import type { SettingProblem } from './settings.ts';

export type StartError = StoreError | DiscordError | { module: 'app'; code: 'portNotFree' | 'metricsPortNotFree' };

/** What is wrong and what to do about it, for whoever runs the bot. `setting` is null when no setting or switch is to blame. */
export type Explanation = Omit<SettingProblem, 'setting'> & { setting: string | null };

/** `copy` is the newest copy saved before an upgrade, if there is one. */
export function explain(error: StartError, copy: string | null): Explanation {
  const goBack = copy === null ? 'Restore a backup.' : `Restore a backup, or go back to the copy at ${copy}.`;
  switch (error.code) {
    case 'badToken':
      return { setting: 'DISCORD_TOKEN', problem: 'Discord does not accept it', fix: 'Copy the token again from the Bot page of your application in the Discord developer portal, then start the bot again.' };
    case 'accessNotEnabled':
      return {
        setting: 'Server Members Intent', problem: 'it is switched off for your application',
        fix: 'Switch on "Server Members Intent" on the Bot page of your application in the Discord developer portal, then start the bot again.',
      };
    case 'alreadyOpen':
      return { setting: 'DATA_DIR', problem: 'another copy of the bot is using this folder', fix: 'Stop the other copy, or give this one a folder of its own and its own token.' };
    case 'notWritable':
      return { setting: 'DATA_DIR', problem: 'the bot cannot write in this folder', fix: 'Check that the disk has room and that the user the bot runs as may write there.' };
    case 'portNotFree':
      return { setting: 'PORT', problem: 'the bot cannot use this port', fix: 'Stop the program that uses it, or choose another port.' };
    case 'metricsPortNotFree':
      return { setting: 'METRICS_PORT', problem: 'the bot cannot use this port', fix: 'Stop the program that uses it, or choose another port.' };
    case 'newerSchema':
      return {
        setting: null, problem: `the database is version ${error.found}, and this version of the bot knows only up to ${error.supported}`,
        fix: `Start the newer version of the bot again. To stay with this one: ${goBack}`,
      };
    case 'damaged':
      return { setting: null, problem: 'the database is damaged', fix: goBack };
    case 'upgradeFailed':
      return {
        setting: null, problem: 'the database could not be upgraded, and is as it was before',
        fix: `Start the version of the bot you had before. A copy from before the upgrade is at ${error.copyAt}.`,
      };
    case 'unavailable':
    case 'refusalsPaused':
    case 'tooBusy':
      return { setting: null, problem: 'Discord cannot be reached', fix: 'Check the internet connection and status.discord.com, then start the bot again.' };
    default:
      return { setting: null, problem: `Discord refused the connection (${reasonOf(error)})`, fix: 'Update the bot. If that does not help, report it to the project.' };
  }
}

const reasonOf = (error: AppError): string => ('discordCode' in error ? `code ${String(error.discordCode)}` : error.code);
