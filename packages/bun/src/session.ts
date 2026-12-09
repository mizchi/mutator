// Bun session: every dry run and every mutant run is a separate `bun test` process. Bun has no
// programmatic runner API, but it starts in milliseconds, so a process per run stays cheap.
// The sources are instrumented once, in this process; a preload serves them to Bun through a
// runtime plugin. `--isolate` gives each test file a fresh global and module registry, so the
// preload knows which file ran (Bun.main) and static mutants are attributed to every file that
// loads them. Test names and verdicts come from Bun's JUnit report.
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type DryRunResult,
  type InstrumentOptions,
  type Mutant,
  type RunReport,
  type Session,
  type SpawnedCommand,
  type TestInfo,
  type TestLocation,
  DEFAULT_HIT_LIMIT,
  HIT_LIMIT_MESSAGE,
  RunnerSetupError,
  classifyRun,
  emptyDryRun,
  hash,
  instrument,
  instrumentFlags,
  numberDuplicates,
  portableFlags,
  testFingerprint,
  relativePath as relative,
} from '@mizchi/mutator-core';
import { type Bunfig, listTestFiles, readBunfig } from './config.ts';
import { type JunitFile, type JunitTest, parseJunit } from './junit.ts';

// Published builds run from dist/; the preload ships in src/.
export const PRELOAD = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './preload.js' : '../src/preload.js', import.meta.url));

export interface BunSessionOptions {
  root: string;
  /** Absolute paths of the source files to mutate. */
  targets: readonly string[];
  /** bunfig.toml to run with (`bun test --config`); defaults to Bun's own `<root>/bunfig.toml`. */
  configFile?: string;
  /** Worker processes for dry runs (`bun test --parallel`). Mutants run in one process. */
  maxWorkers?: number;
  arid?: InstrumentOptions['arid'];
  excludedMutators?: InstrumentOptions['excludedMutators'];
  weak?: InstrumentOptions['weak'];
  subsumeCoarse?: InstrumentOptions['subsumeCoarse'];
  minimalRelational?: InstrumentOptions['minimalRelational'];
  skipHangs?: InstrumentOptions['skipHangs'];
  enabledMutators?: InstrumentOptions['enabledMutators'];
  mutators?: InstrumentOptions['mutators'];
  ignorers?: InstrumentOptions['ignorers'];
}

/** Bun start-up allowance added to every mutant timeout until a run has been measured. */
const DEFAULT_STARTUP_MS = 2000;
/** Longest argument passed outside Windows (Linux limits one to 128 KiB); longer name patterns run whole files instead. */
const MAX_ARG = 32 * 1024;
/** Windows limits the whole command line, quoted, to this many characters. */
const MAX_WINDOWS_COMMAND_LINE = 32_767;

/** One test file's record, written by the preload once its tests are done. */
interface FileRecord {
  file: string;
  /** False when the file failed to load. */
  loaded: boolean;
  /** Tests that started, numbered from 0 in that order. */
  tests: number;
  /** Tests overlapped (test.concurrent): hits cannot be told apart. */
  overlap: boolean;
  /** The run exceeded its hit limit. */
  hitLimit: boolean;
  // Dry runs only:
  static?: Record<string, number>;
  perTest?: Record<string, Record<string, number>>;
  infected?: Record<string, Record<string, number>>;
  counts?: Record<string, number>;
  spawns?: Record<string, SpawnedCommand[]>;
  /** The module registry: every module the file loaded (absolute). */
  modules?: string[];
}

interface RunOutcome {
  junit: JunitFile[] | undefined;
  records: Map<string, FileRecord>;
  code: number | null;
  timedOut: boolean;
  stderr: string;
  wallMs: number;
}

/**
 * Instrumented sources, shared by the sessions of one run: they are open at the same time and
 * must all see the mutants the run listed, also when a source is edited during the run.
 */
interface Prepared {
  key: string;
  dir: string;
  manifest: string;
  mutants: Mutant[];
  refs: number;
}

const prepared = new Map<string, Prepared>();

/** Numbers plugin objects, so that only sessions given the very same mutators and ignorers share sources. */
const pluginIds = new WeakMap<object, number>();
let nextPluginId = 0;
function pluginId(plugin: object): number {
  let id = pluginIds.get(plugin);
  if (id === undefined) pluginIds.set(plugin, (id = nextPluginId++));
  return id;
}

function prepare(options: BunSessionOptions): Prepared {
  const plugins = [(options.mutators ?? []).map(pluginId), (options.ignorers ?? []).map(pluginId)];
  const key = JSON.stringify([options.root, [...options.targets].sort(), portableFlags(options), plugins]);
  const shared = prepared.get(key);
  if (shared) {
    shared.refs++;
    return shared;
  }
  const dir = mkdtempSync(join(tmpdir(), 'mutator-bun-'));
  try {
    mkdirSync(join(dir, 'src'));
    const files: [string, string, string][] = [];
    const mutants: Mutant[] = [];
    options.targets.forEach((file, i) => {
      const result = instrument(file, readFileSync(file, 'utf8'), { identity: relative(options.root, file), ...instrumentFlags(options) });
      mutants.push(...result.mutants);
      const code = join(dir, 'src', `${i}${extname(file)}`);
      writeFileSync(code, result.code);
      files.push([file, code, loaderOf(file)]);
    });
    const manifest = join(dir, 'manifest.json');
    writeFileSync(manifest, JSON.stringify({ files, filter: pathFilter(options.targets) }));
    const value = { key, dir, manifest, mutants, refs: 1 };
    prepared.set(key, value);
    return value;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Drops a session's hold on the shared sources; the last one removes them. */
function release(shared: Prepared): void {
  if (--shared.refs > 0) return;
  prepared.delete(shared.key);
  rmSync(shared.dir, { recursive: true, force: true });
}

/**
 * A regex source matching exactly these absolute paths, with either separator (Bun may report
 * Windows paths with `/` or `\`). Grouped by directory: Bun compiles it in every test file,
 * and a flat alternation of whole paths takes tens of milliseconds there in a large project.
 */
export function pathFilter(files: readonly string[]): string {
  const sep = '[\\\\/]';
  const byDir = new Map<string, string[]>();
  for (const file of files) {
    const parts = file.split(/[\\/]/).map(escapeRegExp);
    const base = parts.pop()!;
    const dir = parts.join(sep);
    const bases = byDir.get(dir);
    if (bases) bases.push(base);
    else byDir.set(dir, [base]);
  }
  return `^(?:${[...byDir].map(([dir, bases]) => `${dir}${sep}(?:${bases.join('|')})`).join('|')})$`;
}

/** Bun's loader for a source; Bun's own `.js` loader accepts JSX too. */
function loaderOf(file: string): string {
  const ext = extname(file);
  if (ext === '.tsx') return 'tsx';
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'ts';
  return 'jsx';
}

const checked = new Map<string, string | Error>();

/** Fails with a setup error unless `bin` runs a Bun whose test runner has --isolate. */
function checkBun(bin: string, root: string): void {
  let verdict = checked.get(bin);
  if (verdict === undefined) {
    const help = spawnSync(bin, ['test', '--help'], { cwd: root, encoding: 'utf8' });
    if (help.error) {
      verdict = new RunnerSetupError(`mutator: cannot run Bun (${bin}): ${help.error.message}. Install Bun (https://bun.com) or put it on PATH.`);
    } else if (!/--isolate\b/.test(`${help.stdout}${help.stderr}`)) {
      const version = spawnSync(bin, ['--version'], { encoding: 'utf8' }).stdout?.trim() || 'unknown';
      verdict = new RunnerSetupError(`mutator: Bun ${version} has no \`bun test --isolate\`; upgrade Bun to use it with mutator.`);
    } else verdict = 'ok';
    checked.set(bin, verdict);
  }
  if (verdict instanceof Error) throw verdict;
}

export async function createBunSession(options: BunSessionOptions): Promise<Session> {
  const { root } = options;
  const bin = process.versions.bun ? process.execPath : 'bun';
  checkBun(bin, root);
  const bunfig: Bunfig = readBunfig(root, options.configFile);
  const shared = prepare(options);
  let dir: string;
  try {
    dir = mkdtempSync(join(shared.dir, 'session-'));
  } catch (error) {
    release(shared);
    throw error;
  }

  const locations = new Map<string, TestLocation>();
  let startupMs = DEFAULT_STARTUP_MS;
  let runs = 0;
  const children = new Set<ChildProcess>();

  const argvOf = (run: number, args: readonly string[]) => [
    'test',
    '--isolate',
    '--preload',
    PRELOAD,
    '--reporter=junit',
    `--reporter-outfile=${join(dir, `junit-${run}.xml`)}`,
    '--pass-with-no-tests',
    ...(options.configFile ? [`--config=${bunfig.path}`] : []),
    ...args,
  ];

  const bunTest = async (args: readonly string[], env: Record<string, string>, timeoutMs = Infinity): Promise<RunOutcome> => {
    const run = runs++;
    const junitFile = join(dir, `junit-${run}.xml`);
    const outDir = join(dir, `out-${run}`);
    mkdirSync(outDir);
    const argv = argvOf(run, args);
    const started = performance.now();
    const child = spawn(bin, argv, {
      cwd: root,
      detached: true,
      // Test output is not read; a test writing megabytes to stdout must not block the run.
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, MUTATOR_BUN_MANIFEST: shared.manifest, MUTATOR_BUN_OUT: outDir, ...env },
    });
    children.add(child);
    let stderr = '';
    child.stderr!.on('data', (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString();
    });
    let timedOut = false;
    const timer = Number.isFinite(timeoutMs)
      ? setTimeout(() => {
          timedOut = true;
          killGroup(child);
        }, timeoutMs)
      : undefined;
    const code = await new Promise<number | null>((done) => {
      child.on('error', (error) => {
        stderr += String(error);
        done(null);
      });
      child.on('close', (exitCode) => done(exitCode));
    });
    clearTimeout(timer);
    // Workers of --parallel are in the same group; make sure none outlives the run.
    killGroup(child);
    children.delete(child);
    let junit: JunitFile[] | undefined;
    try {
      junit = parseJunit(readFileSync(junitFile, 'utf8'));
    } catch {
      junit = undefined;
    }
    const found: FileRecord[] = [];
    for (const name of readdirSync(outDir)) {
      try {
        found.push(JSON.parse(readFileSync(join(outDir, name), 'utf8')) as FileRecord);
      } catch {
        // A record cut short by a killed process tells nothing.
      }
    }
    // By file, so that what is derived from them does not depend on the directory order.
    const records = new Map(found.map((r) => [normalize(r.file), r] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    rmSync(junitFile, { force: true });
    rmSync(outDir, { recursive: true, force: true });
    return { junit, records, code, timedOut, stderr, wallMs: performance.now() - started };
  };

  const measure = (outcome: RunOutcome) => {
    if (!outcome.junit) return;
    const testsMs = outcome.junit.flatMap((f) => f.tests).reduce((sum, t) => sum + t.durationMs, 0);
    startupMs = Math.max(500, outcome.wallMs - testsMs);
  };

  return {
    mutants: () => shared.mutants,

    configFiles() {
      return [...new Set([...(bunfig.path ? [bunfig.path] : []), ...bunfig.preload])].filter((f) => existsSync(f)).sort();
    },

    async testFiles() {
      return listTestFiles(bunfig.testRoot ?? root, root, bunfig.ignore);
    },

    async dryRun(files) {
      if (files && files.length === 0) return emptyDryRun();
      const count = files?.length ?? Infinity;
      const workers = Math.min(options.maxWorkers ?? availableParallelism(), count);
      const outcome = await bunTest([...(workers > 1 ? [`--parallel=${workers}`] : []), ...(files ?? [])], { MUTATOR_HIT_LIMIT: String(DEFAULT_HIT_LIMIT) });
      if (noOutput(outcome)) throw new Error(`mutator: bun test wrote no report (exit ${outcome.code})\n${outcome.stderr}`);
      measure(outcome);
      const dry = collectDryRun(outcome, root);
      for (const [id, location] of dry.index) locations.set(id, location);
      return dry;
    },

    useTestIndex(index) {
      locations.clear();
      for (const [id, location] of index) locations.set(id, location);
    },

    async runMutant(mutantKey, testIds, { timeoutMs, isStatic = false, hitLimit = DEFAULT_HIT_LIMIT, earlyExit = true }) {
      const names = new Set<string>();
      const files = new Set<string>();
      for (const id of testIds) {
        const location = locations.get(id);
        if (!location) continue;
        files.add(location.moduleId);
        names.add(location.taskId);
      }
      if (files.size === 0) return { status: 'Survived', killedBy: [], durationMs: 0 };
      const run = (filter: readonly string[], bail: boolean) =>
        bunTest([...(bail ? ['--bail'] : []), ...filter, ...files], { MUTATOR_ACTIVE: mutantKey, MUTATOR_HIT_LIMIT: String(hitLimit) }, timeoutMs + startupMs);
      // A static mutant runs whole files, as it is active while they load. So does a pattern
      // too long for the command line.
      const pattern = [`--test-name-pattern=^(?:${[...names].map(escapeRegExp).join('|')})$`];
      const filter = isStatic || !fitsCommandLine([bin, ...argvOf(runs, ['--bail', ...pattern, ...files])]) ? [] : pattern;
      let outcome = await run(filter, earlyExit);
      let durationMs = outcome.wallMs;
      // Selected tests that did not run, with none of them failing, run again through their
      // whole files, without --bail. The report drops characters XML cannot hold (NUL and other
      // control characters), so a pattern built from it misses a test named with them. And
      // --bail stops at the first failing test, also one that was not selected, which a
      // whole-file run includes. The rerun gets its own `timeoutMs`, an exception to it being
      // the budget of the whole run: the first run left selected tests out, and running out of
      // a shared budget would count the mutant as detected (Timeout).
      // With early exit, a selected test that failed decides the mutant; without it (kill
      // matrix), every selected test has to run.
      const left = !outcome.timedOut && outcome.junit ? leftOut(outcome, root, testIds, locations) : undefined;
      let first: RunOutcome | undefined;
      if (left?.missed && !(earlyExit && left.selectedFailed) && (filter.length > 0 || (earlyExit && left.otherFailed))) {
        first = outcome;
        outcome = await run([], false);
        durationMs += outcome.wallMs;
      }
      if (outcome.timedOut) return { status: 'Timeout', timeoutCause: 'time', killedBy: [], durationMs };
      // The process died: a mutant calling process.exit, a crash.
      if (noOutput(outcome)) return { status: 'RuntimeError', killedBy: [], durationMs };
      measure(outcome);
      // A selected test that failed in the first run counts, also when it passes in the rerun.
      const report = runReport(outcome, root, testIds, locations);
      return { ...classifyRun(first ? withFailures(report, runReport(first, root, testIds, locations)) : report), durationMs };
    },

    async close() {
      for (const child of children) killGroup(child);
      rmSync(dir, { recursive: true, force: true });
      release(shared);
    },
  };
}

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === 'win32') {
      if (child.exitCode === null && child.signalCode === null) execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
    } else process.kill(-child.pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/**
 * A full name as its test id holds it: on one line, without the source excerpt (`12 | code`
 * lines up to a caret line) and stack frames (`at ...:12:5`) Bun adds to an Error in a title.
 * A name on one line is kept.
 */
export function idName(fullName: string): string {
  if (!fullName.includes('\n')) return fullName;
  return fullName.replace(/\d+ \|.*(?:\n *\d+ \|.*)*\n *\^$|^ +at .*:\d+:\d+\)?$/gm, '').replace(/\s+/g, ' ').trim();
}

/**
 * Orders the Bun names of tests that share an id name, for numbering them: by the line and
 * column of their stack frames, then by the names themselves. Unlike report order, this is the
 * same in every run of the same source, and adding lines above the tests keeps it.
 */
export function sourceOrder(a: string, b: string): number {
  if (a === b) return 0;
  const [p, q] = [framePositions(a), framePositions(b)];
  for (let i = 0; i < p.length && i < q.length; i++) if (p[i] !== q[i]) return p[i]! - q[i]!;
  return p.length - q.length || (a < b ? -1 : 1);
}

/** The line and column of every stack frame in a full name, in order. */
const framePositions = (fullName: string): number[] => [...fullName.matchAll(/^ +at .*:(\d+):(\d+)\)?$/gm)].flatMap((m) => [Number(m[1]), Number(m[2])]);

/**
 * The test ids of a reported file, `#n` numbering repeated names. The report lists concurrent
 * tests in the order they end, so tests whose full names differ are numbered in `sourceOrder`;
 * only equal full names are numbered in report order. A mutant run's report may also be cut
 * short (--bail leaves out tests that did not run): there the nth test with a full name takes
 * the nth id of the dry run's `index` with that full name.
 */
function* identify(file: JunitFile, root: string, index?: ReadonlyMap<string, TestLocation>): Generator<{ id: string; test: JunitTest }> {
  const rel = relative(root, resolve(root, file.file));
  const distinct = numberDuplicates();
  const ids = new Map<JunitTest, string>();
  for (const [name, tests] of Map.groupBy(file.tests, (test) => `${rel}#${idName(test.fullName)}`)) {
    for (const test of tests.toSorted((a, b) => sourceOrder(a.fullName, b.fullName))) ids.set(test, distinct(name));
    if (!index) continue;
    const indexed = idsByFullName(index, name);
    for (const test of tests) {
      const id = indexed.get(test.fullName)?.shift();
      if (id !== undefined) ids.set(test, id);
    }
  }
  for (const test of file.tests) yield { id: ids.get(test)!, test };
}

/** The ids numbering `name` in the index, by full name, in order. */
function idsByFullName(index: ReadonlyMap<string, TestLocation>, name: string): Map<string, string[]> {
  const ids: string[] = [];
  for (let n = 1, id = name; index.has(id); id = `${name}#${++n}`) ids.push(id);
  return Map.groupBy(ids, (id) => index.get(id)!.taskId);
}

/** Every key of every test's bucket. */
const union = (buckets: Record<string, Record<string, number>> | undefined) => new Set(Object.values(buckets ?? {}).flatMap((b) => Object.keys(b)));

/** Local modules a test file loaded (the preload leaves out node_modules): without itself and the preload, existing files only. */
function localDeps(record: FileRecord | undefined, abs: string, root: string, exists: (file: string) => boolean): string[] {
  const own = new Set([normalize(abs), normalize(PRELOAD)]);
  return (record?.modules ?? [])
    .map((m) => normalize(m))
    .filter((m) => !own.has(m) && exists(m))
    .map((m) => relative(root, m))
    .sort();
}

function collectDryRun(outcome: RunOutcome, root: string): DryRunResult {
  const dry = emptyDryRun();
  const infected = new Map<string, string[]>();
  const spawns = new Map<string, SpawnedCommand[]>();
  const credit = (map: Map<string, string[]>, keys: Iterable<string>, id: string) => {
    for (const key of keys) {
      const ids = map.get(key) ?? [];
      ids.push(id);
      map.set(key, ids);
    }
  };
  // Test files share most of their dependencies.
  const found = new Map<string, boolean>();
  const exists = (file: string) => found.get(file) ?? found.set(file, existsSync(file)).get(file)!;
  /** What a test file loaded: its static mutants and local dependencies. */
  const addFile = (abs: string, record: FileRecord | undefined) => {
    const rel = relative(root, abs);
    const fileStatic = new Set(Object.keys(record?.static ?? {}));
    dry.staticByFile.set(rel, fileStatic);
    for (const key of fileStatic) dry.staticKeys.add(key);
    dry.deps.set(rel, localDeps(record, abs, root, exists));
  };
  const reported = new Set<string>();
  for (const file of outcome.junit ?? []) {
    const abs = normalize(resolve(root, file.file));
    reported.add(abs);
    const record = outcome.records.get(abs);
    addFile(abs, record);
    for (const [key, n] of Object.entries(record?.counts ?? {})) dry.hits.set(key, (dry.hits.get(key) ?? 0) + n);
    const executed = file.tests.filter((t) => t.state !== 'skipped').length;
    // Tests are paired with the preload's numbers in order; when that cannot be trusted,
    // every test of the file is credited with all of the file's hits.
    const aligned = record !== undefined && !record.overlap && record.tests === executed;
    const allHits = aligned ? undefined : union(record?.perTest);
    const allInfected = aligned ? undefined : union(record?.infected);
    const fingerprint = hash(readFileSync(abs, 'utf8'));
    let slot = 0;
    for (const { id, test } of identify(file, root)) {
      // Bun's own name, which --test-name-pattern matches (the id may differ: idName).
      dry.index.set(id, { moduleId: abs, taskId: test.fullName });
      if (test.state === 'skipped') continue;
      const n = String(slot++);
      if (test.state === 'failed') dry.failed.push(id);
      const info: TestInfo = { id, fingerprint: testFingerprint(fingerprint, id), durationMs: test.durationMs };
      dry.tests.push(info);
      credit(dry.coverage, allHits ?? Object.keys(record?.perTest?.[n] ?? {}), id);
      credit(infected, allInfected ?? Object.keys(record?.infected?.[n] ?? {}), id);
      const spawned = aligned ? record?.spawns?.[n] : Object.values(record?.spawns ?? {}).flat();
      if (spawned?.length) spawns.set(id, spawned);
    }
  }
  // Files with no tests in the report: those that failed to load, and those without tests.
  for (const [file, record] of outcome.records) {
    if (reported.has(file)) continue;
    if (!record.loaded) dry.failed.push(relative(root, file));
    addFile(file, record);
  }
  if (dry.failed.length === 0 && outcome.code !== 0) dry.failed.push(exitError(outcome));
  return { ...dry, infected, spawns };
}

/**
 * The process died before Bun wrote its report. Bun writes none when no file loaded, but the
 * preload has recorded each of those files; a record of a file that loaded means a later
 * file ended the process (a mutant calling process.exit, a crash).
 */
function noOutput(outcome: RunOutcome): boolean {
  return !outcome.junit && (outcome.records.size === 0 || [...outcome.records.values()].some((r) => r.loaded));
}

/** `bun test` failed outside any test; with the first error line of its output. */
function exitError(outcome: RunOutcome): string {
  const line = outcome.stderr.split('\n').find((l) => /^\s*(?:error|\w*Error):/.test(l));
  return `bun test exited with code ${outcome.code}${line ? `: ${line.trim()}` : ''}`;
}

/**
 * For a run in which every file loaded: whether it left out some of the selected tests, and
 * whether a selected test, and a test that was not selected, failed.
 */
function leftOut(
  outcome: RunOutcome,
  root: string,
  testIds: readonly string[],
  locations: ReadonlyMap<string, TestLocation>,
): { missed: boolean; selectedFailed: boolean; otherFailed: boolean } | undefined {
  if ([...outcome.records.values()].some((r) => !r.loaded)) return undefined;
  const selected = new Set(testIds);
  const ran = new Set<string>();
  let selectedFailed = false;
  let otherFailed = false;
  for (const file of outcome.junit ?? []) {
    for (const { id, test } of identify(file, root, locations)) {
      if (test.state === 'skipped') continue;
      ran.add(id);
      if (test.state !== 'failed') continue;
      if (selected.has(id)) selectedFailed = true;
      else otherFailed = true;
    }
  }
  return { missed: testIds.some((id) => locations.has(id) && !ran.has(id)), selectedFailed, otherFailed };
}

/**
 * `report` with the failures of selected tests in `earlier` added: a test may fail in both
 * runs in different ways (an assertion, then the hit limit), and each failure counts.
 */
export function withFailures(report: RunReport, earlier: RunReport): RunReport {
  return { ...report, tests: [...report.tests, ...earlier.tests.filter((t) => t.failed && report.selected.has(t.id))] };
}

/**
 * Whether a command line is short enough to start. Windows limits the whole line, with each
 * argument quoted (its quotes and backslashes escaped) and separated by a space; elsewhere one
 * argument stays within MAX_ARG.
 */
export function fitsCommandLine(argv: readonly string[], platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return argv.every((arg) => arg.length <= MAX_ARG);
  return argv.reduce((n, arg) => n + arg.length + (arg.match(/["\\]/g)?.length ?? 0) + 3, 0) <= MAX_WINDOWS_COMMAND_LINE;
}

/** The run as classifyRun reads it. */
function runReport(outcome: RunOutcome, root: string, testIds: readonly string[], locations: ReadonlyMap<string, TestLocation>): RunReport {
  const tests: RunReport['tests'][number][] = [];
  for (const file of outcome.junit ?? []) {
    for (const { id, test } of identify(file, root, locations)) tests.push({ id, failed: test.state === 'failed', messages: test.messages });
  }
  // A file that failed to load is missing from the report; the preload's record tells.
  const fileErrors: RunReport['fileErrors'][number][] = [];
  for (const [file, record] of outcome.records) {
    if (!record.loaded) fileErrors.push({ file: relative(root, file), message: record.hitLimit ? HIT_LIMIT_MESSAGE : 'failed to load' });
  }
  // Bun exits non-zero without a failed test or file for an error between tests.
  const runErrors = outcome.code !== 0 && !tests.some((t) => t.failed) && fileErrors.length === 0 ? [exitError(outcome)] : [];
  return { tests, fileErrors, runErrors, selected: new Set(testIds) };
}
