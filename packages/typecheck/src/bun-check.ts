// Run by `bun` (see bun.ts): a worker that type-checks mutants with Bun's own checker, which
// `Bun.build({ check: true })` exposes with in-memory file contents (`files`).
// A batch of mutants is checked in one build: each mutated text, and each original text for the
// baseline, as a virtual sibling of its file: in the same directory, its imports resolve the same;
// imported by nothing, it affects no other text. The imports of a file in an import cycle (type-only
// ones included) lead back to its original text, which would type its sibling wrongly: bun.ts sends
// such a file's mutants one by one, `inPlace`, to be checked at the file's own path.
// argv: the tsconfig. Reads one batch `{ mutants, inPlace }` per line on stdin, and answers each with
// a line `[key, first new error][]` on stdout. Exits when stdin closes, even in the middle of a build.
import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { applyMutant } from '@mizchi/mutator-core';
import { firstNewError } from './diff.ts';
import { compilerPath, pathKey } from './paths.ts';
import type { TypecheckMutant } from './types.ts';

// Only the part of Bun's API used here (the repository does not depend on bun-types).
declare const Bun: {
  build(options: Record<string, unknown>): Promise<{ logs: { level: string; message: string; position: { file: string } | null }[] }>;
};

type Entry = Readonly<{ path: string; text: string }>;
type Located = Readonly<{ mutant: TypecheckMutant; file: string }>;

const tsconfig = process.argv[2]!;

/** A path next to `file` that no source imports: `a.ts` -> `a.mutator-3.ts`. */
const siblingPath = (file: string, n: number): string => join(dirname(file), `${basename(file, extname(file))}.mutator-${n}${extname(file)}`);

/** `[key, error]` when `found` has an error that `baseline` does not account for. */
const verdict = (key: string, baseline: readonly string[], found: readonly string[]): [string, string][] => {
  const error = firstNewError(baseline, found);
  return error === undefined ? [] : [[key, error]];
};

/**
 * Errors of each entry: type errors as `code message` like the TypeScript checkers report them,
 * other errors (syntax, resolution) as Bun's message (side effect: runs Bun's checker).
 */
const typeErrors = async (entries: readonly Entry[]): Promise<Map<string, string[]>> => {
  const { logs } = await Bun.build({
    entrypoints: entries.map((entry) => compilerPath(entry.path)),
    files: Object.fromEntries(entries.map((entry) => [compilerPath(entry.path), entry.text])),
    tsconfig: compilerPath(tsconfig), check: true, throw: false, target: 'bun', packages: 'external',
  });
  const errors = new Map(entries.map((entry) => [entry.path, [] as string[]]));
  const byKey = new Map(entries.map((entry) => [pathKey(entry.path), entry.path]));
  const unchecked = new Set<string>();
  for (const log of logs) {
    const path = log.level === 'error' && log.position ? byKey.get(pathKey(log.position.file)) : undefined;
    if (path === undefined) continue;
    const match = /^TS(\d+): ([\s\S]*)$/.exec(log.message);
    errors.get(path)!.push(match ? `${match[1]} ${match[2]}` : log.message);
    if (!match) unchecked.add(path);
  }
  // An error before type checking (e.g. a mutant Bun cannot parse) stops it for the whole build:
  // check the other entries again without those.
  const rest = entries.filter((entry) => !unchecked.has(entry.path));
  if (unchecked.size === 0 || rest.length === 0) return errors;
  const checked = await typeErrors(rest);
  return new Map([...errors].map(([path, found]) => [path, checked.get(path) ?? found]));
};

const sources = new Map<string, string>();
/** The mutant with its file's real path, whose text is read once (side effect: reads it). */
const locate = (mutant: TypecheckMutant): Located => {
  const file = realpathSync(resolve(mutant.file));
  if (!sources.has(file)) sources.set(file, readFileSync(file, 'utf8'));
  return { mutant, file };
};

/** Mutants of files outside import cycles, checked as siblings in one build. */
const checkAsSiblings = async (batch: readonly Located[]): Promise<[string, string][]> => {
  const files = [...new Set(batch.map(({ file }) => file))];
  const originals = new Map(files.map((file, n) => [file, { path: siblingPath(file, n), text: sources.get(file)! }]));
  const mutated = batch.map(({ mutant, file }, i) => ({ path: siblingPath(file, files.length + i), text: applyMutant(sources.get(file)!, mutant) }));
  const errors = await typeErrors([...originals.values(), ...mutated]);
  return batch.flatMap(({ mutant, file }, i) => verdict(mutant.key, errors.get(originals.get(file)!.path)!, errors.get(mutated[i]!.path)!));
};

const errorsAt = async (file: string, text: string) => (await typeErrors([{ path: file, text }])).get(file)!;
const baselines = new Map<string, string[]>();
/** Mutants of a file in an import cycle, one build each at the file's own path (and one for its baseline). */
const checkInPlace = async (batch: readonly Located[]): Promise<[string, string][]> => {
  const result: [string, string][] = [];
  for (const { mutant, file } of batch) {
    const source = sources.get(file)!;
    if (!baselines.has(file)) baselines.set(file, await errorsAt(file, source));
    result.push(...verdict(mutant.key, baselines.get(file)!, await errorsAt(file, applyMutant(source, mutant))));
  }
  return result;
};

const lines = createInterface({ input: process.stdin });
// Closed stdin: bun.ts is done with this worker, or gone; a build that never ends must not keep it.
lines.once('close', () => process.exit(0));
for await (const line of lines) {
  const { mutants, inPlace } = JSON.parse(line) as { mutants: TypecheckMutant[]; inPlace: boolean };
  const batch = mutants.map(locate);
  process.stdout.write(`${JSON.stringify(await (inPlace ? checkInPlace(batch) : checkAsSiblings(batch)))}\n`);
}
