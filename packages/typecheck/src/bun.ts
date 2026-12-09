// Without the project's `typescript`: Bun's own type checker (`bun check`, TypeScript 7),
// run in `bun` worker processes (bun-check.ts) because only Bun can call it.
import { spawn, spawnSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { availableParallelism, totalmem } from 'node:os';
import { basename, dirname, isAbsolute, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { inImportCycle, readProgram } from './bun-program.ts';
import { pathKey } from './paths.ts';
import type { CheckerOptions, TypeChecker, TypecheckInputs, TypecheckMutant } from './types.ts';

// Published builds ship the .js scripts next to bun.js.
const script = (name: string) => fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? `./${name}.ts` : `./${name}.js`, import.meta.url));
const CHECK_SCRIPT = script('bun-check');
const INPUTS_SCRIPT = script('bun-inputs');
const RUN_SCRIPT = script('bun-run');
/** This process runs on Bun. */
export const ON_BUN = process.versions.bun !== undefined;
const BUN = ON_BUN ? process.execPath : 'bun';

/**
 * Source bytes per build, counted once per mutant: a build costs about the same whatever its size
 * (Bun loads the whole program for each), but holds a copy of the file per mutant, in memory about
 * 15 times its size.
 */
const BUILD_BYTES = 32 * 1024 * 1024;
/** A build taking longer is stopped: Bun's checker can spin forever on some type errors. */
const BUILD_TIMEOUT_MS = 60_000;
/** A build that timed out with this many mutants or fewer is retried one mutant per build. */
const RETRY_ONE_BY_ONE = 64;
/** Progress is logged at most this often. */
const PROGRESS_INTERVAL_MS = 10_000;

/** Mutants checked in one build: together as siblings, or one at its file's own path (see bun-check.ts). */
export type Batch = Readonly<{ mutants: readonly TypecheckMutant[]; inPlace: boolean }>;

/**
 * The builds for `mutants`: those of files outside import cycles together, in order, up to `budget`
 * source bytes per build; those of files in a cycle one by one.
 */
export const planBatches = (mutants: readonly TypecheckMutant[], inCycle: (file: string) => boolean, size: (file: string) => number, budget = BUILD_BYTES): Batch[] => {
  const batches: Batch[] = [];
  const inPlace: Batch[] = [];
  let current: TypecheckMutant[] = [];
  let bytes = 0;
  for (const mutant of mutants) {
    if (inCycle(mutant.file)) {
      inPlace.push({ mutants: [mutant], inPlace: true });
      continue;
    }
    const added = size(mutant.file);
    if (current.length > 0 && bytes + added > budget) {
      batches.push({ mutants: current, inPlace: false });
      current = [];
      bytes = 0;
    }
    current.push(mutant);
    bytes += added;
  }
  if (current.length > 0) batches.push({ mutants: current, inPlace: false });
  return [...batches, ...inPlace];
};

/**
 * The retries of a build that timed out: about √n mutants per build, one per build from
 * RETRY_ONE_BY_ONE down, so that two more rounds find the mutant behind it among thousands.
 */
export const splitBatch = ({ mutants, inPlace }: Batch): Batch[] => {
  const size = mutants.length <= RETRY_ONE_BY_ONE ? 1 : Math.ceil(Math.sqrt(mutants.length));
  const batches: Batch[] = [];
  for (let at = 0; at < mutants.length; at += size) batches.push({ mutants: mutants.slice(at, at + size), inPlace });
  return batches;
};

/** Worker processes: Bun's checker keeps about 8 cores busy per build, and a worker can grow to a few GB. */
const workerCount = () => Math.max(1, Math.min(Math.floor(availableParallelism() / 8), Math.floor(totalmem() / 2 ** 33)));

type Worker = {
  /** The verdicts of `batch`; undefined when its build does not end within `timeoutMs` (the worker is stopped). */
  check(batch: Batch, timeoutMs: number): Promise<[string, string][] | undefined>;
  /** Kills the worker, and returns once its process has exited: Windows keeps the directory of a live process. */
  close(): Promise<void>;
};

/** A worker process running `command` in `cwd` (side effect: spawns it); see bun-check.ts. */
const startWorker = (command: readonly string[], cwd: string): Worker => {
  const child = spawn(command[0]!, command.slice(1), { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  // A worker that died fails its batch below, rather than the write.
  child.stdin.on('error', () => {});
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
  const exited = new Promise<string>((resolve) => {
    child.once('error', (error) => resolve(error.message));
    child.once('close', (code, signal) => resolve(stderr.trim() || `exited with ${signal ?? `code ${code}`}`));
  });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const stop = async () => {
    child.kill('SIGKILL');
    await exited;
  };
  return {
    async check({ mutants, inPlace }, timeoutMs) {
      // Only what bun-check.ts reads: a mutant of the CLI carries more.
      child.stdin.write(`${JSON.stringify({ mutants: mutants.map(({ key, file, range, replacement }) => ({ key, file, range, replacement })), inPlace })}\n`);
      const timer = new AbortController();
      const reply = await Promise.race([
        replies.next().then((next) => (next.done ? undefined : next.value), () => undefined),
        sleep(timeoutMs, 'timeout' as const, { signal: timer.signal }),
        exited.then(() => undefined),
      ]).finally(() => timer.abort());
      if (reply === 'timeout') {
        await stop();
        return undefined;
      }
      if (reply === undefined) throw new Error(`bun ${basename(command[1] ?? '')} failed: ${await exited}`);
      return JSON.parse(reply) as [string, string][];
    },
    close: stop,
  };
};

type RunOptions = Readonly<{
  workers: number;
  timeoutMs: number;
  log: (message: string) => void;
  onTimeout?: ((key: string) => void) | undefined;
}>;

/**
 * The type errors of the batches' mutants, checked on worker processes running `command` in `cwd`,
 * a batch at a time each. A build that exceeds the timeout is stopped and its mutants are checked
 * again in smaller builds; a mutant whose own build exceeds it gets no error, so it runs as a test
 * (side effect: processes).
 */
export const runBatches = async (command: readonly string[], cwd: string, batches: readonly Batch[], { workers, timeoutMs, log, onTimeout }: RunOptions): Promise<Map<string, string>> => {
  const queue = [...batches];
  let failed = false;
  const errors = new Map<string, string>();
  const total = batches.reduce((sum, batch) => sum + batch.mutants.length, 0);
  let builds = batches.length;
  let built = 0;
  let checked = 0;
  let logged = performance.now();
  const seconds = `${timeoutMs / 1000}s`;
  const work = async () => {
    let worker: Worker | undefined;
    try {
      for (let batch = queue.shift(); batch; batch = queue.shift()) {
        worker ??= startWorker(command, cwd);
        const verdicts = await worker.check(batch, timeoutMs);
        if (failed) break;
        built++;
        if (verdicts === undefined) {
          worker = undefined;
          if (batch.mutants.length > 1) {
            const retries = splitBatch(batch);
            queue.unshift(...retries);
            builds += retries.length;
            log(`typecheck: a Bun build of ${batch.mutants.length} mutants did not finish in ${seconds}; checking them again in ${retries.length} builds`);
            continue;
          }
          const mutant = batch.mutants[0]!;
          onTimeout?.(mutant.key);
          log(`typecheck: Bun did not finish checking mutant ${mutant.key} in ${relative(cwd, mutant.file)} in ${seconds}; it runs as a test`);
        } else {
          for (const [key, error] of verdicts) errors.set(key, error);
        }
        checked += batch.mutants.length;
        if (queue.length > 0 && performance.now() - logged >= PROGRESS_INTERVAL_MS) {
          logged = performance.now();
          log(`typecheck: ${built}/${builds} Bun builds, ${checked}/${total} mutants`);
        }
      }
    } catch (error) {
      // The other workers stop after their current build, without retrying it.
      failed = true;
      throw error;
    } finally {
      await worker?.close();
    }
  };
  // A worker process starts with its first batch: those beyond the batches start none.
  const results = await Promise.allSettled(Array.from({ length: workers }, work));
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
  return errors;
};

/** What bun-run.ts reads: the arguments of `runBatches`, without callbacks. */
export type RunRequest = Readonly<{ command: readonly string[]; cwd: string; batches: readonly Batch[]; options: Omit<RunOptions, 'log' | 'onTimeout'> }>;
/** What bun-run.ts answers: the errors `runBatches` returned, or the message of its failure, and what it logged. */
export type RunReply = Readonly<{ errors?: [string, string][]; failure?: string; logs: string[] }>;

/**
 * `runBatches` for a caller that cannot await it: a child process (bun-run.ts) runs it while this
 * thread waits, so `log` gets its messages once it is done. A caller killed meanwhile leaves that
 * process to finish the check (side effect: processes).
 */
export const runBatchesSync = (command: readonly string[], cwd: string, batches: readonly Batch[], { log, ...options }: Omit<RunOptions, 'onTimeout'>): Map<string, string> => {
  const input = JSON.stringify({ command, cwd, batches, options } satisfies RunRequest);
  // On the runtime of this process: runBatches runs on Node.js and on Bun.
  const { status, stdout, stderr, error } = spawnSync(process.execPath, [RUN_SCRIPT], { encoding: 'utf8', maxBuffer: 1 << 28, input });
  if (status !== 0) throw new Error(`${basename(RUN_SCRIPT)} failed: ${error?.message ?? stderr}`);
  const { errors, failure, logs } = JSON.parse(stdout) as RunReply;
  for (const message of logs) log(message);
  if (failure !== undefined) throw new Error(failure);
  return new Map(errors);
};

/** Runs `bun` in `root` (side effect: a child process). */
const bun = (root: string, args: readonly string[]) => spawnSync(BUN, args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });

/** The TypeScript version Bun type-checks with; undefined without `bun` or without its checker (before Bun 1.4). */
export const bunTypescriptVersion = (root: string): string | undefined => {
  // On Bun, this process is the `bun` that would be asked.
  if (ON_BUN) return process.versions.typescript;
  const { status, stdout } = bun(root, ['-p', 'process.versions.typescript']);
  if (status !== 0) return undefined;
  const version = stdout.trim();
  return /^\d+\.\d+/.test(version) ? version : undefined;
};

/** What bun-inputs.ts lists, with the project directories of the files: an added or removed source file invalidates cached verdicts. */
const programInputs = (root: string, { files, directories }: Readonly<{ files: readonly string[]; directories: readonly string[] }>): TypecheckInputs => {
  const inProject = (file: string) => {
    const path = relative(root, file);
    return !path.startsWith('..') && !isAbsolute(path) && !path.split(sep).includes('node_modules');
  };
  return { files: [...files], directories: [...new Set([...directories, ...files.filter(inProject).map(dirname)])], directoryChecks: [], searches: [] };
};

/** Runs a script of this package with Bun and parses its JSON output (side effect: a child process). */
const runScript = <T>(root: string, args: readonly string[]): T => {
  const { status, stdout, stderr, error } = bun(root, args);
  if (status !== 0) throw new Error(`bun ${basename(args[0] ?? '')} failed: ${error?.message ?? stderr}`);
  return JSON.parse(stdout) as T;
};

/**
 * Whether a file is in an import cycle of the program of `tsconfig` (side effect: lists the
 * program with Bun once, on the first call).
 */
const cycleTest = (root: string, tsconfig: string): ((file: string) => boolean) => {
  let imports: Map<string, string[]> | undefined;
  const found = new Map<string, boolean>();
  return (file) => {
    imports ??= new Map([...readProgram(tsconfig, root, BUN).imports].map(([from, to]) => [pathKey(from), to.map(pathKey)]));
    if (!found.has(file)) found.set(file, inImportCycle(pathKey(realpathSync(file)), imports));
    return found.get(file)!;
  };
};

export const createBunChecker = ({ root, tsconfig, log = () => {} }: CheckerOptions, version: string): TypeChecker => {
  const inCycle = cycleTest(root, tsconfig);
  /** The builds for `mutants` and how to run them: the arguments of runBatches and runBatchesSync (side effect: stats their files, logs the plan). */
  const plan = (mutants: readonly TypecheckMutant[], onTimeout?: (key: string) => void): Parameters<typeof runBatches> => {
    const sizes = new Map<string, number>();
    const size = (file: string) => {
      if (!sizes.has(file)) sizes.set(file, statSync(file).size);
      return sizes.get(file)!;
    };
    const batches = planBatches(mutants, inCycle, size);
    const workers = Math.min(workerCount(), batches.length);
    log(`typecheck: ${mutants.length} mutants in ${batches.length} Bun builds, on ${workers} worker${workers === 1 ? '' : 's'}`);
    return [[BUN, CHECK_SCRIPT, tsconfig], root, batches, { workers, timeoutMs: BUILD_TIMEOUT_MS, log, onTimeout }];
  };
  return {
    version: `${version} via bun check`,
    get inputs() {
      return programInputs(root, runScript<{ files: string[]; directories: string[] }>(root, [INPUTS_SCRIPT, tsconfig, root]));
    },
    check: (mutants) => (mutants.length === 0 ? new Map() : runBatchesSync(...plan(mutants))),
    checkAsync: async (mutants, onTimeout) => (mutants.length === 0 ? new Map() : runBatches(...plan(mutants, onTimeout))),
    // Equivalence needs the checker's types, which Bun does not expose.
    equivalent: () => new Map(),
    close() {},
  };
};

/**
 * Type errors from Bun's checker, equivalences from the project's TypeScript (Bun exposes no types).
 * The project's checker loaded the whole program, so its inputs cover what Bun reads.
 */
export const withBunErrors = (project: TypeChecker, bun: TypeChecker): TypeChecker => ({
  version: bun.version,
  get inputs() {
    return project.inputs;
  },
  check: (mutants) => bun.check(mutants),
  checkAsync: (mutants, onTimeout) => bun.checkAsync(mutants, onTimeout),
  equivalent: (mutants) => project.equivalent(mutants),
  close: () => {
    project.close();
    bun.close();
  },
});
