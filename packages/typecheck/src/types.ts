import type { Range } from '@mizchi/mutator-core';

export interface TypecheckMutant {
  key: string;
  /** Absolute path of the mutated source. */
  file: string;
  range: Range;
  replacement: string;
}

export interface TypeChecker {
  /** TypeScript version checking the project, e.g. `6.0.3`, `7.0.2` or `7.0.2 via bun check`. */
  readonly version: string;
  /** Files and resolution directories consulted by the compiler (absolute paths). */
  readonly inputs: TypecheckInputs;
  /**
   * Mutants that introduce type errors in their own file (diagnostics already
   * present in the original source are ignored): key -> first new error.
   * Bun's checker leaves out a mutant whose check does not finish in time.
   */
  check(mutants: readonly TypecheckMutant[]): Map<string, string>;
  /**
   * The verdicts of `check`. Bun's checker does not block this thread meanwhile, and logs its
   * progress as it comes rather than once it is done; the other checkers block as in `check`.
   * `onTimeout` receives the key of each mutant whose individual Bun build timed out.
   */
  checkAsync(mutants: readonly TypecheckMutant[], onTimeout?: (key: string) => void): Promise<Map<string, string>>;
  /**
   * Mutants proven equivalent from the types of the original source: key -> reason
   * (`equivalent: ...`). Only `a?.b` -> `a.b` where `a` is never nullish; nothing
   * without strictNullChecks and noUncheckedIndexedAccess.
   */
  equivalent(mutants: readonly TypecheckMutant[]): Map<string, string>;
  close(): void;
}

/** Verdicts of one batch of `checkInWorker`, in the order the mutants were given. */
export interface TypecheckBatch {
  keys: string[];
  errors: Map<string, string>;
  equivalent: Map<string, string>;
  timedOut?: ReadonlySet<string>;
}

export interface TypecheckWorkerResult extends Omit<TypecheckBatch, 'keys' | 'timedOut'> {
  version: string;
  inputs: TypecheckInputs;
  timedOut: Set<string>;
}

export type TypecheckWorkerMessage = { batch: TypecheckBatch } | { result: TypecheckWorkerResult | undefined };

export interface TypecheckInputs {
  files: string[];
  /** Directories whose entries were enumerated. */
  directories: string[];
  /** Directories checked only for existence, without depending on their entries. */
  directoryChecks: string[];
  /** Replay these searches to notice newly included files, with the compiler's exact glob rules. */
  searches: TypecheckSearch[];
}

export interface TypecheckSearch {
  directory: string;
  extensions?: readonly string[];
  excludes?: readonly string[];
  includes?: readonly string[];
  depth?: number;
}

export interface CheckerOptions {
  root: string;
  /** Absolute path of the tsconfig to load. */
  tsconfig: string;
  /** Progress of a long check (Bun's checker). */
  log?: ((message: string) => void) | undefined;
}
