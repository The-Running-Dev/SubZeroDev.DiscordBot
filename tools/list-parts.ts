/**
 * Lists every package in the container image with its version and licence, and fails at one that has no licence
 * or whose licence does not fit the bot's (AGPL-3.0). Run in the image build: `node list-parts.ts <app folder> <list>`.
 *
 * The fit is judged for what the bot's program is built from: Node.js and the packages in node_modules. The system
 * packages of the base image are separate programs that lie beside it; each must still come with its licence.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Part {
  name: string;
  version: string;
  /** As the package states it; null when it states none. */
  licence: string | null;
}

/** Licences whose code may be part of a program given out under AGPL-3.0. */
const fitting = new Set([
  '0BSD', 'Apache-2.0', 'Artistic-2.0', 'BlueOak-1.0.0', 'BSD-2-Clause', 'BSD-3-Clause', 'CC0-1.0', 'ISC', 'MIT', 'MIT-0', 'MPL-2.0', 'Unlicense', 'Zlib',
  'GPL-3.0-only', 'GPL-3.0-or-later', 'LGPL-2.1-only', 'LGPL-2.1-or-later', 'LGPL-3.0-only', 'LGPL-3.0-or-later', 'AGPL-3.0-only', 'AGPL-3.0-or-later',
]);

/** One licence, a choice (`A OR B`) or a sum (`A AND B`). Anything more involved does not pass, for a person to look at. */
export function fits(licence: string): boolean {
  const inner = licence.replace(/^\((.*)\)$/, '$1');
  const choice = inner.split(' OR ');
  const sum = inner.split(' AND ');
  if (choice.length > 1 && sum.length === 1) return choice.some((one) => fitting.has(one));
  return sum.every((one) => fitting.has(one));
}

/** Every package under a node_modules folder, the nested ones too. A folder that is no package counts as one without a licence. */
export function packagesIn(modules: string): Part[] {
  if (!existsSync(modules)) return [];
  const folders = readdirSync(modules, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .flatMap((entry) => (entry.name.startsWith('@') ? readdirSync(join(modules, entry.name)).map((name) => `${entry.name}/${name}`) : [entry.name]));
  return folders.flatMap((folder) => {
    const manifest = join(modules, folder, 'package.json');
    const read = existsSync(manifest) ? (JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string; license?: unknown }) : {};
    const licence = typeof read.license === 'string' && read.license !== '' ? read.license : null;
    return [{ name: folder, version: read.version ?? '?', licence }, ...packagesIn(join(modules, folder, 'node_modules'))];
  });
}

export function problems(parts: Part[]): string[] {
  return parts.flatMap(({ name, version, licence }) => {
    if (licence === null) return [`${name} ${version} states no licence.`];
    return fits(licence) ? [] : [`${name} ${version}: the licence "${licence}" does not fit AGPL-3.0, or is not one this check knows.`];
  });
}

/** Debian keeps each package's licence in its copyright file. Only some name the licences in a form that can be read. */
export function systemPart(name: string, version: string, copyright: string | null): Part {
  if (copyright === null || copyright.trim() === '') return { name, version, licence: null };
  const named = [...new Set([...copyright.matchAll(/^License:[ \t]*(\S.*?)[ \t]*$/gm)].map((found) => found[1]))];
  const where = `/usr/share/doc/${name}/copyright`;
  return { name, version, licence: named.length > 0 ? `${named.join(', ')} (${where})` : `see ${where}` };
}

function systemParts(): Part[] {
  // The braces are dpkg's own, not a template's.
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a dpkg-query format
  const installed = execFileSync('dpkg-query', ['-W', '-f', '${Package}\\t${Version}\\n'], { encoding: 'utf8' });
  return installed.trim().split('\n').map((line) => {
    const [name = '', version = ''] = line.split('\t');
    const file = `/usr/share/doc/${name}/copyright`;
    return systemPart(name, version, existsSync(file) ? readFileSync(file, 'utf8') : null);
  });
}

const line = ({ name, version, licence }: Part): string => `${name}\t${version}\t${licence}`;

if (import.meta.main) {
  const [app, list] = process.argv.slice(2);
  if (app === undefined || list === undefined) throw new Error('Usage: node list-parts.ts <app folder> <list file>');
  const bot = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')) as { name: string; version: string; license: string };
  const program: Part[] = [
    { name: bot.name, version: bot.version, licence: bot.license },
    // Node.js is MIT; its own licence file names what is built into it.
    { name: 'node', version: process.versions.node, licence: existsSync('/usr/local/LICENSE') ? 'MIT' : null },
    ...packagesIn(join(app, 'node_modules')),
    ...packagesIn('/usr/local/lib/node_modules'),
  ];
  const system = systemParts();
  const wrong = [...problems(program), ...system.filter((part) => part.licence === null).map((part) => `${part.name} ${part.version} has no licence file.`)];
  if (wrong.length > 0) {
    process.stderr.write(`${wrong.join('\n')}\n`);
    process.exit(1);
  }
  writeFileSync(list, [
    '# Every package in this image: name, version, licence, with tabs between them.',
    '',
    '# The bot and what its program is built from. What is built into Node.js is named in /usr/local/LICENSE.',
    ...program.map(line),
    '',
    '# The system packages of the base image (Debian), which are programs of their own.',
    ...system.map(line),
    '',
  ].join('\n'));
}
