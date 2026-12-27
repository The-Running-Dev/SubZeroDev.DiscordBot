// Fails when a module imports one that design/10-design.md does not let it depend on, reaches past a module's
// index.ts, or uses a Discord package outside `discord`.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const features = ['settings', 'journal', 'clearing', 'schedules', 'moderation', 'roles', 'levels', 'servers'];
const featureBase = ['core', 'store', 'discord', 'access', 'settings', 'journal'];
export const allowed: Record<string, string[]> = {
  core: [],
  store: ['core'],
  discord: ['core'],
  access: ['core', 'discord'],
  settings: ['core', 'store', 'discord', 'access'],
  journal: ['core', 'store', 'discord', 'access', 'settings'],
  clearing: featureBase,
  schedules: [...featureBase, 'clearing'],
  moderation: featureBase,
  roles: featureBase,
  levels: featureBase,
  identity: ['core', 'store', 'discord'],
  servers: [...featureBase, 'clearing', 'schedules', 'moderation', 'roles', 'levels', 'identity'],
  commands: ['core', 'discord', 'access', ...features],
  web: ['core', 'discord', 'access', 'identity', ...features],
  app: ['core', 'store', 'discord', 'access', 'identity', ...features, 'commands', 'web'],
};

const importPattern = /\b(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(?\s*['"]([^'"]+)['"]/g;
const discordPackage = /^(@discordjs\/|discord\.js|discord-api-types)/;

export function findViolations(src: string): string[] {
  const found: string[] = [];
  if (!existsSync(src)) return found;
  for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
    const file = join(entry.parentPath, entry.name);
    const parts = relative(src, file).split(sep);
    const label = parts.join('/');
    const from = parts[0] as string;
    // Tests drive the whole program and the stand-in for Discord, so only shipped code is held to the table.
    if (entry.name.endsWith('.test.ts') || from === 'testing') continue;
    if (parts.length === 1 || !(from in allowed)) {
      found.push(`${label}: not inside a module named in the design`);
      continue;
    }
    for (const match of readFileSync(file, 'utf8').matchAll(importPattern)) {
      const target = (match[1] ?? match[2]) as string;
      if (discordPackage.test(target) && from !== 'discord') found.push(`${label}: uses ${target}; only discord may`);
      if (!target.startsWith('.')) continue;
      const inside = relative(src, resolve(dirname(file), target)).split(sep);
      const to = inside[0] as string;
      if (to === from) continue;
      if (!allowed[from]?.includes(to)) found.push(`${label}: ${from} may not depend on ${to}`);
      else if (inside.length !== 2 || inside[1] !== 'index.ts') found.push(`${label}: import ${to} through its index.ts`);
    }
  }
  return found;
}

export function findCycle(graph: Record<string, string[]>): string[] | null {
  const done = new Set<string>();
  const visit = (node: string, path: string[]): string[] | null => {
    if (path.includes(node)) return [...path.slice(path.indexOf(node)), node];
    if (done.has(node)) return null;
    for (const next of graph[node] ?? []) {
      const cycle = visit(next, [...path, node]);
      if (cycle) return cycle;
    }
    done.add(node);
    return null;
  };
  for (const node of Object.keys(graph)) {
    const cycle = visit(node, []);
    if (cycle) return cycle;
  }
  return null;
}

if (import.meta.main) {
  const problems = findViolations(fileURLToPath(new URL('../src', import.meta.url)));
  const cycle = findCycle(allowed);
  if (cycle) problems.push(`the module table has a cycle: ${cycle.join(' -> ')}`);
  process.stdout.write(problems.length ? `${problems.join('\n')}\n` : 'Module boundaries hold.\n');
  process.exitCode = problems.length ? 1 : 0;
}
