/**
 * Builds the release image for ordinary and ARM servers, tagged with the version, and has each one run `check`.
 * It publishes nothing. An image for the other kind of processor needs Docker's emulation.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const docker = (...args: string[]): void => {
  execFileSync('docker', args, { stdio: 'inherit' });
};
const settings = ['DISCORD_TOKEN=x', 'DISCORD_CLIENT_SECRET=x', 'PUBLIC_URL=http://localhost:8080'].flatMap((value) => ['--env', value]);

for (const architecture of ['amd64', 'arm64']) {
  const platform = `linux/${architecture}`;
  const tag = `subzerodev-discordbot:${version}-${architecture}`;
  docker('build', '--platform', platform, '--tag', tag, '.');
  docker('run', '--rm', '--platform', platform, ...settings, tag, 'check');
}
