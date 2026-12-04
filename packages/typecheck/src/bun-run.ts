// Run by Node.js or Bun (see runBatchesSync in bun.ts): `runBatches` for a caller that cannot await it.
// Reads a `RunRequest` as JSON on stdin; writes a `RunReply` as JSON on stdout.
import { text } from 'node:stream/consumers';
import { type RunReply, type RunRequest, runBatches } from './bun.ts';

const { command, cwd, batches, options } = JSON.parse(await text(process.stdin)) as RunRequest;
const logs: string[] = [];
const outcome = await runBatches(command, cwd, batches, { ...options, log: (message) => logs.push(message) }).then(
  (errors) => ({ errors: [...errors] }),
  (error: Error) => ({ failure: error.message }),
);
process.stdout.write(JSON.stringify({ ...outcome, logs } satisfies RunReply));
