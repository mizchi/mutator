import { expect, test } from 'bun:test';
import { rethrow } from '../src/rethrow.ts';

// Bun names these tests with a source excerpt of this file, a caret line and a stack frame.
test.each([[new Error('boom')], [new Error('boom')], [new TypeError('bad')]])('rethrows %p', (error) => {
  expect(() => rethrow(error)).toThrow(error);
});
