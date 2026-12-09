// How Bun's checker splits mutants into builds, and runs them on worker processes that may hang.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { type Batch, planBatches, runBatches, runBatchesSync, splitBatch } from '../src/bun.ts';
import type { TypecheckMutant } from '../src/types.ts';

const mutant = (key: string, file = '/p/a.ts'): TypecheckMutant => ({ key, file, range: { start: 0, end: 1 }, replacement: 'x' });
const keys = (batches: readonly Batch[]) => batches.map((batch) => [batch.inPlace, ...batch.mutants.map((m) => m.key)]);

describe('planBatches', () => {
  const size = (file: string) => ({ '/p/a.ts': 40, '/p/b.ts': 30, '/p/big.ts': 500 })[file] ?? 10;

  test('groups mutants outside import cycles in order, up to the budget of source bytes per build', () => {
    const mutants = [mutant('a1'), mutant('a2'), mutant('b1', '/p/b.ts'), mutant('a3'), mutant('b2', '/p/b.ts')];
    expect(keys(planBatches(mutants, () => false, size, 100))).toEqual([[false, 'a1', 'a2'], [false, 'b1', 'a3', 'b2']]);
  });

  test('a mutant of a file larger than the budget gets a build of its own', () => {
    expect(keys(planBatches([mutant('a1'), mutant('big1', '/p/big.ts'), mutant('a2')], () => false, size, 100))).toEqual([[false, 'a1'], [false, 'big1'], [false, 'a2']]);
  });

  test('checks mutants of files in an import cycle one by one, in place, after the others', () => {
    const inCycle = (file: string) => file === '/p/c.ts';
    const mutants = [mutant('c1', '/p/c.ts'), mutant('a1'), mutant('c2', '/p/c.ts'), mutant('a2')];
    expect(keys(planBatches(mutants, inCycle, size, 100))).toEqual([[false, 'a1', 'a2'], [true, 'c1'], [true, 'c2']]);
  });
});

describe('splitBatch', () => {
  const batch = (n: number, inPlace = false): Batch => ({ mutants: Array.from({ length: n }, (_, i) => mutant(`m${i}`)), inPlace });

  test('retries a large build in builds of about √n mutants', () => {
    const retries = splitBatch(batch(1000));
    expect(retries.map((retry) => retry.mutants.length)).toEqual([...Array(31).fill(32), 8]);
    expect(retries.flatMap((retry) => retry.mutants)).toEqual(batch(1000).mutants);
  });

  test('retries a small build one mutant per build', () => {
    expect(splitBatch(batch(64)).map((retry) => retry.mutants.length)).toEqual(Array(64).fill(1));
  });
});

const worker = [process.execPath, fileURLToPath(new URL('./fixtures/fake-bun-worker.mjs', import.meta.url))];
const cwd = process.cwd();
const siblings = (...names: string[]): Batch => ({ mutants: names.map((name) => mutant(name, join(cwd, 'src/a.ts'))), inPlace: false });

test('reports only the individual mutant that still times out after splitting the build', async () => {
  const timeouts: string[] = [];
  const result = await runBatches(worker, cwd, [siblings('hang1', 'bad1', 'ok1')], {
    workers: 1,
    timeoutMs: 500,
    log: () => {},
    onTimeout: (key) => timeouts.push(key),
  });
  expect(timeouts).toEqual(['hang1']);
  expect([...result.keys()]).toEqual(['bad1']);
});

// runBatchesSync runs runBatches in a child process: the same verdicts, logs and failures.
describe.each<[string, typeof runBatches]>([
  ['runBatches', runBatches],
  ['runBatchesSync', async (...args) => runBatchesSync(...args)],
])('%s', (_name, runBatches) => {
  const run = (batches: readonly Batch[], logs: string[] = [], workers = 2) =>
    runBatches(worker, cwd, batches, { workers, timeoutMs: 500, log: (message) => logs.push(message) });

  test('checks every batch on the workers', async () => {
    const result = await run([siblings('ok1', 'bad1'), siblings('bad2'), siblings('ok2'), { mutants: [mutant('bad3')], inPlace: true }]);
    expect([...result.keys()].sort()).toEqual(['bad1', 'bad2', 'bad3']);
  });

  test('stops a build that does not end, and leaves only the mutant behind it unchecked', async () => {
    const logs: string[] = [];
    const result = await run([siblings('ok1', 'hang1', 'bad1', 'ok2'), siblings('bad2')], logs);
    expect([...result.keys()].sort()).toEqual(['bad1', 'bad2']);
    expect(logs).toEqual([
      'typecheck: a Bun build of 4 mutants did not finish in 0.5s; checking them again in 4 builds',
      `typecheck: Bun did not finish checking mutant hang1 in ${join('src', 'a.ts')} in 0.5s; it runs as a test`,
    ]);
  });

  test('a worker that fails fails the check, with what it wrote on stderr', async () => {
    await expect(run([siblings('ok1'), siblings('crash1'), siblings('ok2')], [], 1)).rejects.toThrow(/^bun fake-bun-worker\.mjs failed: worker crashed$/);
  });

  test('after a worker fails, the others stop after their current build without retrying it', async () => {
    const logs: string[] = [];
    await expect(run([siblings('crash1'), siblings('hang1', 'ok1')], logs)).rejects.toThrow(/worker crashed/);
    expect(logs).toEqual([]);
  });

  test('returns once its worker processes have exited, those stopped on a timeout too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bun-batches-'));
    try {
      const file = join(dir, 'pids');
      await runBatches([...worker, file], cwd, [siblings('ok1'), siblings('hang1')], { workers: 2, timeoutMs: 500, log: () => {} });
      const pids = readFileSync(file, 'utf8').trim().split('\n').map(Number);
      const alive = (pid: number) => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      };
      expect(pids).toHaveLength(2);
      expect(pids.filter(alive)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
