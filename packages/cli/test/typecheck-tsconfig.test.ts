// `typecheckTsconfig`: mutants are type-checked with a tsconfig other than `<root>/tsconfig.json`.
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { ConfigError } from '../src/config.ts';
import { type RunOptions, runMutation } from '../src/run.ts';
import { fixtureGit } from './fixture-git.ts';

const tmpRoot = fileURLToPath(new URL('../../../.tmp', import.meta.url));
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const LIB = `export function firstPositive(xs: readonly number[]): number {
  for (const x of xs) {
    if (x > 0) {
      return x;
    }
  }
  return -1;
}
export function label(kind: 'a' | 'b' | 'c'): string {
  switch (kind) {
    case 'a':
      return 'alpha';
    case 'b':
      return 'beta';
    default:
      return 'other';
  }
}
`;

/** The project's tsconfig rejects unused names and unreachable code; tsconfig.mutants.json extends it without those checks. */
function project(): string {
  const root = join(tmpRoot, `tct-${process.pid}-${Math.random().toString(36).slice(2)}`);
  roots.push(root);
  const files = {
    'vitest.config.ts': `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['test/**/*.test.ts'] } });\n`,
    'tsconfig.json': JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, target: 'es2022', module: 'nodenext', moduleResolution: 'nodenext', allowImportingTsExtensions: true, noUnusedLocals: true, noUnusedParameters: true, allowUnreachableCode: false },
      include: ['src'],
    }),
    'tsconfig.mutants.json': JSON.stringify({ extends: './tsconfig.json', compilerOptions: { noUnusedLocals: false, noUnusedParameters: false, allowUnreachableCode: true } }),
    'src/lib.ts': LIB,
    'test/lib.test.ts': "import { expect, test } from 'vitest';\nimport { firstPositive, label } from '../src/lib.ts';\ntest('lib', () => {\n  expect(firstPositive([-2, 3, 5])).toBe(3);\n  expect(firstPositive([-1])).toBe(-1);\n  expect(label('a')).toBe('alpha');\n  expect(label('b')).toBe('beta');\n  expect(label('c')).toBe('other');\n});\n",
  };
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

const count = (entries: { status: string }[], status: string) => entries.filter((e) => e.status === status).length;
const statuses = (entries: { mutant: { key: string }; status: string }[]) => Object.fromEntries(entries.map((e) => [e.mutant.key, e.status]));

describe('typecheckTsconfig', { timeout: 120_000 }, () => {
  // Each way the type check runs: alongside mutant execution, before it (a time budget), and alongside the dry run (--since).
  test.each<[string, RegExp, (root: string) => Partial<RunOptions>]>([
    ['alongside mutant execution', /s, alongside mutant execution$/, () => ({})],
    ['before mutant execution', /s$/, () => ({ timeBudget: 3600 })],
    ['alongside the dry run', /s, alongside the dry run$/, (root) => {
      fixtureGit(root, 'init', '-q');
      fixtureGit(root, 'add', '.');
      fixtureGit(root, 'commit', '-q', '-m', 'init', '--no-gpg-sign');
      writeFileSync(join(root, 'src/lib.ts'), LIB.replaceAll("'other'", "'rest'"));
      writeFileSync(join(root, 'test/lib.test.ts'), "import { expect, test } from 'vitest';\nimport { label } from '../src/lib.ts';\ntest('lib', () => { expect(label('c')).toBe('rest'); });\n");
      return { since: 'HEAD', scope: 'scope' };
    }],
  ])('%s: mutants the project tsconfig rejects only for an unused name or unreachable code run', async (_name, logged, setup) => {
    const root = project();
    const options = { root, concurrency: 1, ...setup(root) };
    const own = await runMutation({ ...options, snapshotPath: join(root, '.mutator/own.json') });
    const logs: string[] = [];
    const other = await runMutation({ ...options, typecheckTsconfig: 'tsconfig.mutants.json', snapshotPath: join(root, '.mutator/other.json'), log: (m) => logs.push(m) });
    const freed = other.entries.filter((e) => e.status !== 'CompileError' && statuses(own.entries)[e.mutant.key] === 'CompileError');
    expect(freed.length).toBeGreaterThan(0);
    // They ran, and the tests detect them.
    expect(freed.map((e) => e.status)).toEqual(freed.map(() => 'Killed'));
    // A real type error is still one: `'a'` -> `''` is no member of the union.
    expect(count(other.entries, 'CompileError')).toBeGreaterThan(0);
    expect(count(other.entries, 'CompileError')).toBe(count(own.entries, 'CompileError') - freed.length);
    expect(logs.filter((m) => m.startsWith('typecheck (TypeScript ')).map((m) => logged.test(m))).toEqual([true]);
  });

  test('changing the tsconfig does not reuse the verdicts of the other one', async () => {
    const root = project();
    const own = await runMutation({ root, concurrency: 1 });
    const other = await runMutation({ root, concurrency: 1, typecheckTsconfig: 'tsconfig.mutants.json' });
    expect(count(other.entries, 'CompileError')).toBeLessThan(count(own.entries, 'CompileError'));
    const back = await runMutation({ root, concurrency: 1 });
    expect(statuses(back.entries)).toEqual(statuses(own.entries));
  });

  test('an edit to the named tsconfig starts cold, as an edit to tsconfig.json does', async () => {
    const root = project();
    const options = { root, concurrency: 1, typecheckTsconfig: 'tsconfig.mutants.json' };
    const loose = await runMutation(options);
    // Now it rejects what tsconfig.json rejects: the mutants that ran before must not keep their Killed.
    writeFileSync(join(root, 'tsconfig.mutants.json'), JSON.stringify({ extends: './tsconfig.json' }));
    const strict = await runMutation(options);
    expect(count(strict.entries, 'CompileError')).toBeGreaterThan(count(loose.entries, 'CompileError'));
    expect(statuses(strict.entries)).toEqual(statuses((await runMutation({ root, concurrency: 1, snapshotPath: join(root, '.mutator/own.json') })).entries));
  });

  test('naming tsconfig.json is the default, but then it has to exist', async () => {
    const root = project();
    const own = await runMutation({ root, concurrency: 1 });
    const named = await runMutation({ root, concurrency: 1, typecheckTsconfig: 'tsconfig.json' });
    expect(named.executed).toBe(0);
    expect(statuses(named.entries)).toEqual(statuses(own.entries));
    rmSync(join(root, 'tsconfig.json'));
    await expect(runMutation({ root, concurrency: 1, typecheckTsconfig: 'tsconfig.json' })).rejects.toThrow(`typecheck tsconfig not found: ${join(realpathSync.native(root), 'tsconfig.json')}`);
    // Not named, a missing tsconfig.json only turns the type check off.
    expect(count((await runMutation({ root, concurrency: 1 })).entries, 'CompileError')).toBe(0);
  });

  test('an absolute path under an aliased root is the same tsconfig as the relative one under the real root', async () => {
    const root = project();
    // In a directory of its own, under a name the root has no file of: the path is more than the file's name.
    mkdirSync(join(root, 'config'));
    writeFileSync(join(root, 'config/tsconfig.loose.json'), JSON.stringify({ extends: '../tsconfig.mutants.json' }));
    const alias = `${root}-alias`;
    roots.push(alias);
    symlinkSync(realpathSync.native(root), alias, 'junction');
    const logs: string[] = [];
    // As the CLI passes it: absolute, below the root as the user spelled it.
    const aliased = await runMutation({ root: alias, concurrency: 1, typecheckTsconfig: join(alias, 'config/tsconfig.loose.json'), log: (m) => logs.push(m) });
    expect(logs.filter((m) => m.startsWith('typecheck failed'))).toEqual([]);
    expect(count(aliased.entries, 'CompileError')).toBe(count((await runMutation({ root, concurrency: 1, typecheckTsconfig: 'tsconfig.mutants.json', snapshotPath: join(root, '.mutator/flat.json') })).entries, 'CompileError'));
    const direct = await runMutation({ root: realpathSync.native(root), concurrency: 1, typecheckTsconfig: 'config/tsconfig.loose.json' });
    expect(direct.executed).toBe(0);
    expect(statuses(direct.entries)).toEqual(statuses(aliased.entries));
  });

  test('a tsconfig that is no file is a config error, unless the type check is off', async () => {
    const root = project();
    const run = runMutation({ root, concurrency: 1, typecheckTsconfig: 'tsconfig.missing.json' });
    await expect(run).rejects.toThrow(ConfigError);
    await expect(run).rejects.toThrow(`typecheck tsconfig not found: ${join(realpathSync.native(root), 'tsconfig.missing.json')}`);
    await expect(runMutation({ root, concurrency: 1, typecheckTsconfig: 'src' })).rejects.toThrow(ConfigError);
    const off = await runMutation({ root, concurrency: 1, typecheck: false, typecheckTsconfig: 'tsconfig.missing.json' });
    expect(count(off.entries, 'CompileError')).toBe(0);
  });
});
