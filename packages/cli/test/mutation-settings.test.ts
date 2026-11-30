import { describe, expect, test } from 'vitest';
import { mutationSettings } from '../src/reuse.ts';

const setup = { runner: 'vitest' as const, arid: undefined, plugins: { fingerprint: null } };
const settings = (options: Record<string, unknown>) => mutationSettings({ root: '/p', ...options }, setup);

describe('mutationSettings', () => {
  // A setting that changes which mutants are placed must change the environment: mutants placed
  // only under the new setting have no cached coverage.
  test.each([
    ['skipSubsumed', { skipSubsumed: true }],
    ['skipHangs', { skipHangs: true }],
    ['minimalRelational', { minimalRelational: true }],
    ['enabledMutators', { enabledMutators: ['ArrayElement'] }],
    // Not which mutants are placed, but which of them compile: the cached type verdicts are the other tsconfig's.
    ['typecheckTsconfig', { typecheckTsconfig: 'tsconfig.mutants.json' }],
  ])('%s changes the environment', (_name, options) => {
    expect(settings(options)).not.toBe(settings({}));
  });

  test('an absent flag and its default give the same environment', () => {
    expect(settings({ skipHangs: false, skipSubsumed: false, minimalRelational: false, enabledMutators: [] })).toBe(settings({}));
  });

  test('a tsconfig for mutants is the same environment as a relative or an absolute path', () => {
    expect(settings({ typecheckTsconfig: '/p/tsconfig.mutants.json' })).toBe(settings({ typecheckTsconfig: 'tsconfig.mutants.json' }));
    expect(settings({ typecheckTsconfig: '/p/tsconfig.mutants.json' })).not.toContain('/p/');
  });

  test('a tsconfig nothing reads leaves the environment alone: the default one, or any with the type check off', () => {
    expect(settings({ typecheckTsconfig: 'tsconfig.json' })).toBe(settings({}));
    expect(settings({ typecheck: false, typecheckTsconfig: 'tsconfig.mutants.json' })).toBe(settings({ typecheck: false }));
  });

  test('the order of enabled mutators does not matter', () => {
    expect(settings({ enabledMutators: ['ObjectProperty', 'ArrayElement'] })).toBe(settings({ enabledMutators: ['ArrayElement', 'ObjectProperty'] }));
  });
});
