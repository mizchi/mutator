import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { BaselineError, runMutation } from '../src/run.ts';
import { fixtureGit as git } from './fixture-git.ts';

const fixture = fileURLToPath(new URL('../../jest/test/fixtures/esm', import.meta.url));
// Inside packages/cli so the fixture resolves `jest` from this package's node_modules.
const tmpRoot = fileURLToPath(new URL('../.tmp', import.meta.url));

describe('runMutation with Jest (ESM)', { timeout: 120_000 }, () => {
  let root: string;
  beforeEach(() => {
    mkdirSync(tmpRoot, { recursive: true });
    root = join(tmpRoot, `jest-${process.pid}-${Math.random().toString(36).slice(2)}`);
    cpSync(fixture, root, { recursive: true });
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'init');
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const byStatus = (report: Awaited<ReturnType<typeof runMutation>>) => {
    const out: Record<string, string[]> = {};
    for (const r of report.entries) (out[r.status] ??= []).push(`${r.mutant.original} -> ${r.mutant.replacement}`);
    return out;
  };

  test('classifies mutants, then a second run reuses everything', async () => {
    const first = await runMutation({ root, runner: 'jest', concurrency: 2 });
    const statuses = byStatus(first);
    expect(statuses.Killed).toContain('a + b -> a - b');
    expect(statuses.Killed).toContain('10 * 2 -> 10 / 2');
    expect(statuses.Survived).toContain('age >= 18 -> age > 18');
    expect(statuses.NoCoverage).toContain('x * 3 -> x / 3');
    expect(statuses.Timeout).toContain('i-- -> i++');
    expect(first.executed).toBeGreaterThan(0);

    const second = await runMutation({ root, runner: 'jest' });
    expect(second.executed).toBe(0);
    expect(second.dryRunFiles).toEqual([]);
    expect(byStatus(second)).toEqual(statuses);
  });

  test('a forced dry run refreshes verdicts after a Jest helper changes', async () => {
    writeFileSync(join(root, 'src/positive.js'), 'export const positive = (n) => n > 0;');
    writeFileSync(join(root, '__tests__/positive.test.js'), "import { positive } from '../src/positive.js';\nimport { check } from '../helper.js';\ntest('positive', () => check(positive));");
    const helper = join(root, 'helper.js');
    writeFileSync(helper, 'export function check(positive) { expect(positive(5)).toBe(true); }');
    const options = { root, runner: 'jest', concurrency: 1, include: ['src/positive.js'], typecheck: false } as const;
    const boundary = (report: Awaited<ReturnType<typeof runMutation>>) => report.entries.find((e) => e.mutant.original === 'n > 0' && e.mutant.replacement === 'n >= 0');
    expect(boundary(await runMutation(options))).toMatchObject({ status: 'Survived', source: 'run' });

    writeFileSync(helper, 'export function check(positive) { expect(positive(5)).toBe(true); expect(positive(0)).toBe(false); }');
    expect(boundary(await runMutation({ ...options, fullDryRun: true }))).toMatchObject({ status: 'Killed', source: 'run' });
    expect(boundary(await runMutation(options))).toMatchObject({ status: 'Killed', source: 'reuse' });
  });

  test('with --since, a changed test file Jest does not collect is reported', async () => {
    writeFileSync(join(root, 'jest.config.js'), "export default { testEnvironment: 'node', transform: {}, testMatch: ['**/__tests__/**/*.test.js'] };\n");
    git(root, 'commit', '-qam', 'only __tests__');
    mkdirSync(join(root, 'test'));
    writeFileSync(join(root, 'test/extra.test.js'), "test('x', () => {});\n");
    const report = await runMutation({ root, runner: 'jest', since: 'HEAD' });
    expect(report.uncollectedTests).toEqual(['test/extra.test.js']);
  });

  test('plugin modules reach the Jest transformer', async () => {
    writeFileSync(
      join(root, 'plugin.js'),
      `export default { name: 'p', mutators: [{ name: 'ZeroAge', visit(node) { if (node.type === 'Literal' && node.value === 18) return [{ replacement: '0' }]; } }] };\n`,
    );
    const report = await runMutation({ root, runner: 'jest', plugins: ['./plugin.js'], concurrency: 1 });
    expect(byStatus(report).Killed).toContain('18 -> 0');
  });

  test('auto picks jest from the jest config', async () => {
    const logs: string[] = [];
    const report = await runMutation({ root, log: (m) => logs.push(m) });
    expect(logs).toContain('runner: jest');
    expect(byStatus(report).Killed).toContain('a + b -> a - b');
  });

  test('a failing baseline names each failing test or file with its first error', async () => {
    writeFileSync(join(root, '__tests__/fails.test.js'), "import { add } from '../src/math.js';\ntest('wrong sum', () => {\n  expect(add(1, 2)).toBe(4);\n});\n");
    writeFileSync(join(root, '__tests__/broken.test.js'), "import { add } from '../src/math.js';\nthrow new Error('boom while importing broken');\ntest('never', () => add(1, 1));\n");
    const error = await runMutation({ root, runner: 'jest', concurrency: 1 }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(BaselineError);
    const message = (error as Error).message;
    expect(message).toContain('__tests__/fails.test.js#wrong sum');
    expect(message).toMatch(/Expected: 4/);
    expect(message).toContain('__tests__/broken.test.js');
    expect(message).toContain('boom while importing broken');
  });
});
