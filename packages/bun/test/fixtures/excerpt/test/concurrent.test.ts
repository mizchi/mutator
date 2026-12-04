import { expect, test } from 'bun:test';

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

// Bun reports concurrent tests in the order they end, and --bail leaves out those still
// running. When the session test sets MUTATOR_TEST_SWAP, the second row ends first; set to
// `fail`, it fails as well.
test.concurrent.each([[new Error('late'), 1], [new Error('late'), 2]])('ends %p', async (_error, row) => {
  const swap = process.env.MUTATOR_TEST_SWAP;
  await sleep((row === 2) === (swap !== undefined) ? 10 : 200);
  expect(swap === 'fail' && row === 2).toBe(false);
});
