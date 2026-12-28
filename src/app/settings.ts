import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { type GuildId, parseSnowflake } from '../core/index.ts';

export interface Settings {
  token: string;
  /** For signing in to the dashboard. */
  clientSecret: string;
  /** Where people reach the dashboard, without a slash at the end. */
  publicUrl: string;
  dataDirectory: string;
  port: number;
  /** Where the figures are served. Null when they are not. */
  metricsPort: number | null;
  /** Where the source of this running version is. */
  sourceUrl: string;
  /** Servers that the bot leaves. */
  blockedGuildIds: GuildId[];
}
/** Never holds the value of a secret. */
export interface SettingProblem { setting: string; problem: string; fix: string }
type Environment = Record<string, string | undefined>;

export const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
const project = 'https://github.com/The-Running-Dev/SubZeroDev.DiscordBot';
/** Until the first release there is no tag to point to. */
const usualSource = version === '0.0.0' ? project : `${project}/tree/v${version}`;

const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

export const dataDirectoryOf = (env: Environment): string => env.DATA_DIR?.trim() || '/data';

function webAddress(text: string): URL | null {
  const url = URL.canParse(text) ? new URL(text) : null;
  return url && /^https?:$/.test(url.protocol) && url.username === '' && url.password === '' ? url : null;
}

/** Reads every setting before it answers, so that all mistakes show at once. A blank setting counts as not set. */
export function readSettings(env: Environment): { settings: Settings; problems: [] } | { settings: null; problems: SettingProblem[] } {
  const problems: SettingProblem[] = [];
  const wrong = (setting: string, problem: string, fix: string): string => {
    problems.push({ setting, problem, fix });
    return '';
  };
  const text = (name: string): string => env[name]?.trim() ?? '';

  /** A secret comes from the setting itself or from the file that `<name>_FILE` points to. */
  function secret(name: string, where: string): string {
    const fileSetting = `${name}_FILE`;
    const file = text(fileSetting);
    if (file !== '' && text(name) !== '') return wrong(name, `${name} and ${fileSetting} are both set`, 'Keep one of them.');
    let value = text(name);
    if (file !== '') {
      try {
        value = readFileSync(file, 'utf8').trim();
      } catch {
        return wrong(fileSetting, 'the file cannot be read', 'Give the path of a file that the bot may read.');
      }
      if (value === '') return wrong(fileSetting, 'the file is empty', `Put the value in the file. It is ${where}.`);
    }
    if (value === '') return wrong(name, 'it is missing', `Copy it from ${where}.`);
    return /\s/.test(value) ? wrong(file === '' ? name : fileSetting, 'the value has a space or a line break in it', `Copy only the value itself from ${where}.`) : value;
  }

  const token = secret('DISCORD_TOKEN', 'the Bot page of your application in the Discord developer portal');
  const clientSecret = secret('DISCORD_CLIENT_SECRET', 'the OAuth2 page of your application in the Discord developer portal');

  const address = text('PUBLIC_URL');
  const url = webAddress(address);
  const example = 'Give the address where people will open the dashboard, such as https://bot.example.com, or http://localhost:8080 for this computer only.';
  if (address === '') wrong('PUBLIC_URL', 'it is missing', example);
  else if (url === null || url.search !== '' || url.hash !== '') wrong('PUBLIC_URL', 'it is not a plain web address', example);
  else if (url.protocol === 'http:' && !localHosts.has(url.hostname)) wrong('PUBLIC_URL', 'it starts with http://, which is allowed only for this computer', 'Use an https:// address.');

  const port = text('PORT') || '8080';
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) wrong('PORT', 'it is not a port number', 'Give a number from 1 to 65535, or leave it out for 8080.');

  const metrics = text('METRICS_PORT');
  if (metrics !== '' && (!/^\d{1,5}$/.test(metrics) || Number(metrics) < 1 || Number(metrics) > 65535)) wrong('METRICS_PORT', 'it is not a port number', 'Give a number from 1 to 65535, or leave it out to serve no figures.');
  else if (metrics !== '' && Number(metrics) === Number(port)) wrong('METRICS_PORT', 'it is the same port as PORT', 'Give the figures a port of their own, or leave it out to serve none.');

  const sourceUrl = text('SOURCE_URL') || usualSource;
  if (webAddress(sourceUrl) === null) wrong('SOURCE_URL', 'it is not a web address', 'Give the address where the source of the version you run can be read, or leave it out if you changed nothing.');

  const blocked = text('BLOCKED_GUILD_IDS').split(',').map((id) => id.trim()).filter((id) => id !== '');
  if (blocked.some((id) => parseSnowflake(id) === null)) wrong('BLOCKED_GUILD_IDS', 'something in it is not a server ID', 'Give server IDs with commas between them, or leave it out. To see a server\'s ID, switch on Developer Mode in Discord and right-click the server.');

  if (problems.length > 0 || url === null) return { settings: null, problems };
  return { settings: { token, clientSecret, publicUrl: url.href.replace(/\/+$/, ''), dataDirectory: dataDirectoryOf(env), port: Number(port), metricsPort: metrics === '' ? null : Number(metrics), sourceUrl, blockedGuildIds: blocked as GuildId[] }, problems: [] };
}

/** Looks at the data folder without making or changing anything. One that does not exist yet is fine: the bot makes it. */
export function dataDirectoryProblem(path: string): SettingProblem | null {
  const setting = 'DATA_DIR';
  try {
    if (!statSync(path).isDirectory()) return { setting, problem: 'it is not a folder', fix: 'Give the path of a folder.' };
    accessSync(path, constants.R_OK | constants.W_OK);
    return null;
  } catch (problem) {
    if (problem instanceof Error && 'code' in problem && problem.code === 'ENOENT') return null;
    return { setting, problem: 'the bot may not write in this folder', fix: 'Let the user that the bot runs as write there.' };
  }
}
