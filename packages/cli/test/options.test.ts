import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { ConfigError } from '../src/config.ts';
import { parseCli, resolveOptions } from '../src/options.ts';

function project(config?: object): string {
  const dir = mkdtempSync(join(tmpdir(), 'mutator-options-'));
  if (config) writeFileSync(join(dir, 'mutator.config.json'), JSON.stringify(config));
  return dir;
}

const resolve = (root: string, ...argv: string[]) => resolveOptions(['--root', root, ...argv], root);

describe('resolveOptions', () => {
  test('--watch respects an explicit base and works outside a Git worktree', async () => {
    const root = project();
    expect((await resolve(root, '--watch')).run.since).toBeUndefined();
    expect((await resolve(root, '--watch', '--since', 'main')).run).toMatchObject({ since: 'main', includeTestChanges: true });
    expect((await resolve(root, '--watch', '--since', 'main', '--no-include-test-changes')).run.includeTestChanges).toBeUndefined();
  });

  test('watch throttle accepts millisecond intervals in the Node timer range', () => {
    expect(parseCli(['--watch']).watchThrottleMs).toBe(1000);
    expect(parseCli(['--watch', '--watch-throttle', '0']).watchThrottleMs).toBe(0);
    expect(parseCli(['--watch', '--watch-throttle', '2500']).watchThrottleMs).toBe(2500);
    for (const invalid of ['-1', '', '1.5', 'slow', '2147483648']) {
      expect(() => parseCli(['--watch', `--watch-throttle=${invalid}`])).toThrow('--watch-throttle');
    }
  });

  test('defaults', async () => {
    const root = project();
    const options = await resolve(root);
    expect(options).toMatchObject({
      root,
      reporters: new Set(['text']),
      reportDir: join(root, '.mutator', 'report'),
      thresholds: { high: 80, low: 60, break: null },
      failOnSurvived: false,
      run: { scope: 'node', fullDryRun: false, callGraph: false },
    });
    expect(options.configPath).toBeUndefined();
    expect(options.run.typecheck).toBeUndefined();
  });

  test('config file fields map onto run options', async () => {
    const root = project({
      include: ['lib/**'],
      exclude: ['lib/x.ts'],
      since: 'main',
      scope: 'scope',
      concurrency: 3,
      vitestConfig: 'vitest.unit.ts',
      arid: { callees: ['metrics.*'] },
      experimentalCallgraph: true,
      fullDryRun: true,
      reporters: ['json'],
      reportDir: 'out',
      thresholds: { break: 70 },
      failOnSurvived: true,
      typecheck: 'auto',
    });
    const options = await resolve(root);
    expect(options).toMatchObject({
      configPath: join(root, 'mutator.config.json'),
      reporters: new Set(['json']),
      reportDir: join(root, 'out'),
      thresholds: { high: 80, low: 60, break: 70 },
      failOnSurvived: true,
      run: {
        typecheck: 'auto',
        include: ['lib/**'],
        exclude: ['lib/x.ts'],
        since: 'main',
        scope: 'scope',
        concurrency: 3,
        configFile: join(root, 'vitest.unit.ts'),
        arid: { callees: ['metrics.*'] },
        callGraph: true,
        fullDryRun: true,
      },
    });
  });

  test('--only selects mutant keys; agent is a reporter', async () => {
    const options = await resolve(project(), '--only', 'a', '--only', 'b', '--reporter', 'agent');
    expect(options.run.only).toEqual(new Set(['a', 'b']));
    expect(options.reporters).toEqual(new Set(['agent']));
  });

  test('simplify is a reporter', async () => {
    expect((await resolve(project(), '--reporter', 'simplify', '--reporter', 'text')).reporters).toEqual(new Set(['simplify', 'text']));
  });

  test('typecheck: config value, overridden by --no-typecheck', async () => {
    const root = project({ typecheck: true });
    expect((await resolve(root)).run.typecheck).toBe(true);
    expect((await resolve(root, '--no-typecheck')).run.typecheck).toBe(false);
    expect((await resolve(project())).run.typecheck).toBeUndefined();
  });

  test('typecheckTsconfig: relative to the root in the config file, to the cwd for --typecheck-tsconfig', async () => {
    const root = project({ typecheckTsconfig: 'tsconfig.mutants.json' });
    expect((await resolve(root)).run.typecheckTsconfig).toBe(join(root, 'tsconfig.mutants.json'));
    const cwd = project();
    expect((await resolveOptions(['--root', root, '--typecheck-tsconfig', 'config/tsconfig.json'], cwd)).run.typecheckTsconfig).toBe(join(cwd, 'config/tsconfig.json'));
    expect((await resolve(project())).run.typecheckTsconfig).toBeUndefined();
  });

  test('CLI flags override the config file', async () => {
    const root = project({ since: 'main', scope: 'scope', reporters: ['json'], failOnSurvived: true, arid: false, thresholds: { break: 70, high: 95 } });
    const options = await resolve(root, '--since', 'dev', '--scope', 'node', '--reporter', 'html', '--no-fail-on-survived', '--arid-callee', 'x.*', '--threshold-break', '40');
    expect(options).toMatchObject({
      reporters: new Set(['html']),
      failOnSurvived: false,
      thresholds: { high: 95, low: 60, break: 40 },
      run: { since: 'dev', scope: 'node', arid: { callees: ['x.*'] } },
    });
  });

  test('--no-arid still disables arid suppression', async () => {
    expect((await resolve(project(), '--no-arid')).run.arid).toBe(false);
  });

  test('--config-file picks an explicit config', async () => {
    const root = project({ since: 'a' });
    writeFileSync(join(root, 'ci.json'), '{"since":"b"}');
    const options = await resolve(root, '--config-file', join(root, 'ci.json'));
    expect(options.run.since).toBe('b');
    expect(options.configPath).toBe(join(root, 'ci.json'));
  });

  test('invalid flags are ConfigErrors naming the flag', async () => {
    const root = project();
    await expect(resolve(root, '--scope', 'file')).rejects.toThrow(ConfigError);
    await expect(resolve(root, '--scope', 'file')).rejects.toThrow('command line: --scope must be one of "node", "scope"');
    await expect(resolve(root, '--reporter', 'xml')).rejects.toThrow('--reporter[0] must be one of');
    await expect(resolve(root, '-j', 'many')).rejects.toThrow('--concurrency must be integer');
    await expect(resolve(root, '--threshold-break', 'x')).rejects.toThrow('--threshold-break must be number');
    await expect(resolve(root, '--bogus')).rejects.toThrow(ConfigError);
  });

  test('merged thresholds stay consistent', async () => {
    await expect(resolve(project({ thresholds: { low: 90 } }))).rejects.toThrow('thresholds.high (80) must be >= thresholds.low (90)');
  });
});

describe('runner options', () => {
  test('runner and jestConfig from the config file; --runner overrides', async () => {
    const root = project({ runner: 'jest', jestConfig: 'jest.unit.js' });
    expect((await resolve(root)).run).toMatchObject({ runner: 'jest', jestConfigFile: join(root, 'jest.unit.js') });
    expect((await resolve(root, '--runner', 'vitest')).run.runner).toBe('vitest');
    expect((await resolve(project())).run.runner).toBe('auto');
  });

  test('an unknown runner is a ConfigError', async () => {
    await expect(resolve(project(), '--runner', 'mocha')).rejects.toThrow('--runner must be one of "vitest", "jest", "bun", "playwright", "auto"');
  });
});

describe('plugins options', () => {
  test('config plugins / excludedMutators reach run options; CLI flags override', async () => {
    const root = project({ plugins: ['./a.ts'], excludedMutators: ['Regex'] });
    expect((await resolve(root)).run).toMatchObject({ plugins: ['./a.ts'], excludedMutators: ['Regex'] });
    expect((await resolve(root, '--plugin', './b.ts', '--exclude-mutator', 'FnValue')).run).toMatchObject({ plugins: ['./b.ts'], excludedMutators: ['FnValue'] });
  });
});

describe('critical regions', () => {
  test('globs from the config file, overridden by --critical; none by default', async () => {
    expect((await resolve(project())).critical).toEqual([]);
    const root = project({ critical: ['src/auth/**'] });
    expect((await resolve(root)).critical).toEqual(['src/auth/**']);
    expect((await resolve(root, '--critical', 'src/pay/**', '--critical', 'src/acl.ts')).critical).toEqual(['src/pay/**', 'src/acl.ts']);
  });
});

describe('large-run options', () => {
  test('maxWorkers sets a total worker budget independently of session concurrency', async () => {
    const root = project({ maxWorkers: 4 });
    expect((await resolve(root)).run.maxWorkers).toBe(4);
    expect((await resolve(root, '--watch', '-j', '2', '--max-workers', '7')).run).toMatchObject({ concurrency: 2, maxWorkers: 7 });
    await expect(resolve(root, '--max-workers', '0')).rejects.toThrow('--max-workers must be >= 1');
    await expect(resolve(root, '--max-workers', '1.5')).rejects.toThrow('--max-workers must be integer');
  });

  test('shard is parsed from config or CLI, with independent default report directories', async () => {
    const root = project({ shard: '1/4' });
    expect((await resolve(root)).run.shard).toEqual({ index: 1, total: 4 });
    const options = await resolve(root, '--shard', '2/4');
    expect(options.run.shard).toEqual({ index: 2, total: 4 });
    expect(options.reportDir).toBe(join(root, '.mutator/report/shard-2-of-4'));
    expect((await resolve(root, '--report-dir', 'custom')).reportDir).toBe(join(root, 'custom'));
    await expect(resolve(root, '--shard', '5/4')).rejects.toThrow('--shard');
    await expect(resolve(root, '--shard', '0/4')).rejects.toThrow('--shard');
  });

  test('mutantsPerLine / timeBudget from the config file; flags override', async () => {
    const root = project({ mutantsPerLine: 2, timeBudget: 300 });
    expect((await resolve(root)).run).toMatchObject({ mutantsPerLine: 2, timeBudget: 300 });
    expect((await resolve(root, '--mutants-per-line', '1', '--time-budget', '600')).run).toMatchObject({ mutantsPerLine: 1, timeBudget: 600 });
    const defaults = (await resolve(project())).run;
    expect(defaults.mutantsPerLine).toBeUndefined();
    expect(defaults.timeBudget).toBeUndefined();
  });

  test('invalid values are ConfigErrors naming the flag', async () => {
    const root = project();
    await expect(resolve(root, '--mutants-per-line', '0')).rejects.toThrow('--mutants-per-line must be >= 1');
    await expect(resolve(root, '--mutants-per-line', '1.5')).rejects.toThrow('--mutants-per-line must be integer');
    await expect(resolve(root, '--time-budget=-1')).rejects.toThrow('--time-budget must be >= 0');
    await expect(resolve(root, '--time-budget', 'soon')).rejects.toThrow('--time-budget must be number');
  });
});

describe('kill matrix', () => {
  test('test change selection and shared cache can be enabled and negated', async () => {
    const root = project({ includeTestChanges: true, sharedCache: true });
    expect((await resolve(root)).run).toMatchObject({ includeTestChanges: true, sharedCache: true });
    const disabled = (await resolve(root, '--no-include-test-changes', '--no-shared-cache')).run;
    expect(disabled.includeTestChanges).toBeUndefined();
    expect(disabled.sharedCache).toBeUndefined();
    expect((await resolve(project(), '--include-test-changes', '--shared-cache')).run).toMatchObject({ includeTestChanges: true, sharedCache: true });
  });

  test('off by default; from the config file, or --kill-matrix / --no-kill-matrix', async () => {
    expect((await resolve(project())).run.killMatrix).toBeUndefined();
    expect((await resolve(project(), '--kill-matrix')).run.killMatrix).toBe(true);
    const root = project({ killMatrix: true });
    expect((await resolve(root)).run.killMatrix).toBe(true);
    expect((await resolve(root, '--no-kill-matrix')).run.killMatrix).toBeUndefined();
  });
});

describe('runner config files', () => {
  test('--config is the vitest config and --jest-config the jest config', async () => {
    const root = project();
    const options = await resolve(root, '--config', 'vitest.unit.ts', '--jest-config', 'jest.unit.mjs');
    expect(options.run).toMatchObject({ configFile: join(root, 'vitest.unit.ts'), jestConfigFile: join(root, 'jest.unit.mjs') });
  });

  test('--bun-config (or bunConfig) is the bunfig.toml for bun test', async () => {
    const root = project({ runner: 'bun', bunConfig: 'bunfig.ci.toml' });
    expect((await resolve(root)).run).toMatchObject({ runner: 'bun', bunConfigFile: join(root, 'bunfig.ci.toml') });
    expect((await resolve(root, '--bun-config', 'other.toml')).run).toMatchObject({ bunConfigFile: join(root, 'other.toml') });
  });

  test('--playwright-config (or playwrightConfig) is the playwright config', async () => {
    const root = project({ playwrightConfig: 'e2e/playwright.config.ts' });
    expect((await resolve(root)).run).toMatchObject({ playwrightConfigFile: join(root, 'e2e/playwright.config.ts') });
    expect((await resolve(root, '--playwright-config', 'pw.config.ts')).run).toMatchObject({ playwrightConfigFile: join(root, 'pw.config.ts') });
    expect((await resolve(root, '--runner', 'playwright')).run.runner).toBe('playwright');
  });

  test('Playwright can be enabled explicitly in mutator.config.ts', async () => {
    const root = project();
    writeFileSync(join(root, 'mutator.config.ts'), "export default { runner: 'playwright', playwrightConfig: 'e2e/playwright.config.ts', playwrightSourceCoverage: true, concurrency: 2, timeBudget: 300 };\n");
    expect((await resolve(root)).run).toMatchObject({
      runner: 'playwright', playwrightConfigFile: join(root, 'e2e/playwright.config.ts'), playwrightSourceCoverage: true, concurrency: 2, timeBudget: 300,
    });
  });
});

describe('weak mutation option', () => {
  test('config weakMutation: false, and --no-weak-mutation', async () => {
    expect((await resolve(project({ weakMutation: false }))).run).toMatchObject({ weakMutation: false });
    expect((await resolve(project(), '--no-weak-mutation')).run).toMatchObject({ weakMutation: false });
    expect((await resolve(project())).run.weakMutation).toBeUndefined();
  });
});
