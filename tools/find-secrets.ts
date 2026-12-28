// S29.4: looks for tokens, secrets and message text in the source history, in the release image and in logs.
//
//   node tools/find-secrets.ts [--history] [--image <name>] [--env <file>] [--text <words>] [<file>...]
//
// `--env` also looks for the values of that .env file, such as your own token. They are never printed, and neither is
// anything that was found: a finding names the place and the kind. Exit 0 means nothing was found.
import { execFileSync, spawn } from 'node:child_process';
import { createReadStream, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { parseArgs } from 'node:util';

/** What a secret looks like, wherever it came from. */
export const patterns: [string, RegExp][] = [
  ['a Discord bot token', /[MNO][A-Za-z\d_-]{22,27}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,45}/],
  ['a Discord webhook address', /discord(?:app)?\.com\/api\/webhooks\/\d{17,20}\/[\w-]{60}/],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----\r?\n[A-Za-z\d+/=]{20}/],
  ['a GitHub token', /\bgh[pousr]_[A-Za-z\d]{36}|\bgithub_pat_\w{60}/],
  ['an AWS access key', /\bAKIA[A-Z\d]{16}\b/],
];

/** The values worth looking for in a .env file: those of the settings that are secret. */
export const secretsIn = (env: string): [string, string][] =>
  env.split('\n').flatMap((line): [string, string][] => {
    const [, name, value] = /^\s*(?:export\s+)?(DISCORD_TOKEN|DISCORD_CLIENT_SECRET)\s*=\s*["']?([^"'\s]{8,})/.exec(line) ?? [];
    return name === undefined || value === undefined ? [] : [[`the value of ${name}`, value]];
  });

export const found = (text: string, exact: [string, string][]): string[] => [
  ...patterns.filter(([, pattern]) => pattern.test(text)).map(([kind]) => kind),
  ...exact.filter(([, value]) => text.includes(value)).map(([kind]) => kind),
];

/** What is known to hold something of such a shape, and may. */
const expected: [RegExp, string][] = [
  // GnuTLS carries the keys its self-test uses, which are published with its source.
  [/^usr\/lib\/[^/]+\/libgnutls\.so[.\d]*$/, 'a private key'],
];
export const isExpected = (file: string, kind: string): boolean => expected.some(([name, what]) => what === kind && name.test(file));

/** The files in a tar archive, as `docker export` writes it. */
export function* tarFiles(archive: Buffer): Generator<[string, Buffer]> {
  let longName = '';
  for (let at = 0; at + 512 <= archive.length && archive[at] !== 0; ) {
    const header = archive.subarray(at, at + 512);
    const field = (from: number, to: number) => header.toString('utf8', from, to).split('\0')[0] ?? '';
    const size = Number.parseInt(field(124, 136).trim() || '0', 8);
    const type = field(156, 157);
    const body = archive.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') longName = /\d+ path=([^\n]*)\n/.exec(body.toString())?.[1] ?? '';
    else if (type === 'L') longName = body.toString().split('\0')[0] ?? '';
    else {
      const prefix = field(345, 500);
      const name = longName || (prefix === '' ? field(0, 100) : `${prefix}/${field(0, 100)}`);
      longName = '';
      if (type === '0' || type === '') yield [name, body];
    }
  }
}

/** Windows PowerShell writes UTF-16 when output is sent to a file: that is read as the text it is. */
async function* asUtf8(stream: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let decoder: InstanceType<typeof TextDecoder> | null | undefined;
  let start = Buffer.alloc(0);
  for await (const chunk of stream) {
    let data = chunk;
    if (decoder === undefined) {
      start = Buffer.concat([start, chunk]);
      if (start.length < 2) continue;
      const mark = start.readUInt16BE(0);
      decoder = mark === 0xfffe ? new TextDecoder('utf-16le') : mark === 0xfeff ? new TextDecoder('utf-16be') : null;
      data = start;
    }
    yield decoder === null ? data : Buffer.from(decoder.decode(data, { stream: true }));
  }
  if (decoder === undefined && start.length > 0) yield start;
}

/** Reads in pieces, each with the end of the one before, so that nothing is missed where two meet. */
async function search(stream: AsyncIterable<Buffer>, exact: [string, string][]): Promise<{ kinds: string[]; bytes: number }> {
  const kinds = new Set<string>();
  let tail = '';
  let bytes = 0;
  for await (const chunk of asUtf8(stream)) {
    bytes += chunk.length;
    const text = tail + chunk.toString('latin1');
    for (const kind of found(text, exact)) kinds.add(kind);
    tail = text.slice(-4096);
  }
  return { kinds: [...kinds], bytes };
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { history: { type: 'boolean' }, image: { type: 'string' }, env: { type: 'string' }, text: { type: 'string', multiple: true } },
  });
  if (!values.history && values.image === undefined && positionals.length === 0) throw new Error('there is nothing to look in: give --history, --image or a file');
  const own = values.env === undefined ? [] : secretsIn(readFileSync(values.env, 'utf8'));
  if (values.env !== undefined && own.length === 0) throw new Error(`${values.env}: no value of DISCORD_TOKEN or DISCORD_CLIENT_SECRET in it`);
  const exact: [string, string][] = [
    ...own,
    // Files are read byte by byte, so what is looked for is turned into the bytes it has there.
    ...(values.text ?? []).map((words): [string, string] => ['the message text looked for', Buffer.from(words).toString('latin1')]),
  ];
  let findings = 0;
  const look = async (place: string, stream: AsyncIterable<Buffer>) => {
    const { kinds, bytes } = await search(stream, exact);
    if (bytes === 0) throw new Error(`${place}: there was nothing to read`);
    findings += kinds.length;
    process.stdout.write(`${place}: ${bytes} bytes, ${kinds.length === 0 ? 'nothing found' : `FOUND ${kinds.join(', ')}`}\n`);
  };
  const output = async (place: string, command: string, parameters: string[]) => {
    const child = spawn(command, parameters, { stdio: ['ignore', 'pipe', 'inherit'] });
    const done = new Promise<number | null>((ended, failed) => child.once('error', failed).once('close', ended));
    await look(place, child.stdout);
    if ((await done) !== 0) throw new Error(`${command} ${parameters[0]} failed`);
  };

  if (values.history) {
    const root = resolve(import.meta.dirname, '..');
    // `-m` shows what a merge itself changed, which is otherwise left out.
    await output('the source history', 'git', ['-C', root, 'log', '--all', '--format=%B', '--patch', '-m', '--text']);
    const notes = execFileSync('git', ['-C', root, 'for-each-ref', '--format=%(contents)', 'refs/tags']);
    if (notes.toString().trim() !== '') await look('the messages of the tags', Readable.from([notes]));
  }
  if (values.image !== undefined) {
    const name = `find-secrets-${process.pid}`;
    execFileSync('docker', ['create', '--name', name, values.image], { stdio: 'ignore' });
    const folder = mkdtempSync(join(tmpdir(), 'find-secrets-'));
    try {
      // Everything in the image, file by file, and what it was built with.
      const archive = join(folder, 'image.tar');
      execFileSync('docker', ['export', '--output', archive, name], { stdio: 'inherit' });
      let files = 0;
      let here = 0;
      for (const [file, data] of tarFiles(readFileSync(archive))) {
        files += 1;
        for (const kind of found(data.toString('latin1'), exact)) {
          const known = isExpected(file, kind);
          if (!known) here += 1;
          process.stdout.write(`${values.image}: ${file}: ${known ? 'expected' : 'FOUND'} ${kind}\n`);
        }
      }
      if (files === 0) throw new Error(`${values.image}: there was nothing to read`);
      findings += here;
      process.stdout.write(`the files of ${values.image}: ${files} files, ${here === 0 ? 'nothing found' : `FOUND ${here}`}\n`);
      await output(`the settings of ${values.image}`, 'docker', ['image', 'inspect', values.image]);
    } finally {
      execFileSync('docker', ['rm', name], { stdio: 'ignore' });
      rmSync(folder, { recursive: true, force: true });
    }
  }
  for (const file of positionals) await look(file, createReadStream(file));
  process.exitCode = findings === 0 ? 0 : 1;
}

if (import.meta.main) await main();
