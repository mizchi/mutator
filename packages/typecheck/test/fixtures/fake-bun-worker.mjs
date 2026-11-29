// A stand-in for bun-check.ts, for runBatches: answers each batch with its `bad*` mutants as type
// errors, never answers a batch with a `hang*` mutant (like a build that spins), and dies on `crash*`.
import { createInterface } from 'node:readline';

const lines = createInterface({ input: process.stdin });
lines.once('close', () => process.exit(0));
for await (const line of lines) {
  const { mutants } = JSON.parse(line);
  if (mutants.some((m) => m.key.startsWith('crash'))) {
    process.stderr.write('worker crashed\n');
    process.exit(3);
  }
  if (mutants.some((m) => m.key.startsWith('hang'))) continue;
  process.stdout.write(`${JSON.stringify(mutants.filter((m) => m.key.startsWith('bad')).map((m) => [m.key, 'TS2322 bad']))}\n`);
}
