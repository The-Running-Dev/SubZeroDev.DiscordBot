// What must hold before a tag is published: it names the version in package.json, and every step of the checklist that
// comes before publishing has passed.
//
//   node tools/check-release.ts v1.0.0
import { readFileSync } from 'node:fs';

export function problems(tag: string, version: string, checklist: string): string[] {
  const before = checklist.split('\n## After publishing')[0] ?? '';
  const steps = [...before.matchAll(/^\| (\d+\.\d+) \|.*\|([^|]*)\|\r?$/gm)];
  const open = steps.filter(([, , result]) => !/^\s*pass\b/i.test(result ?? '')).map(([, step]) => step);
  return [
    ...(tag === `v${version}` ? [] : [`the tag ${tag} does not name the version ${version} of package.json`]),
    ...(steps.length > 0 ? [] : ['the checklist has no steps']),
    ...(open.length === 0 ? [] : [`not passed in release/checklist.md: ${open.join(', ')}`]),
  ];
}

if (import.meta.main) {
  const read = (file: string): string => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const { version } = JSON.parse(read('package.json')) as { version: string };
  const found = problems(process.argv[2] ?? '', version, read('release/checklist.md'));
  for (const problem of found) process.stderr.write(`${problem}\n`);
  process.exitCode = found.length === 0 ? 0 : 1;
}
