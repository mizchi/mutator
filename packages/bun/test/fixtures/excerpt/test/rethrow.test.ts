import { expect, test } from 'bun:test';
import { rethrow } from '../src/rethrow.ts';

// Bun names these tests with a source excerpt of this file, a caret line and a stack frame.
test.each([[new Error('boom')], [new Error('boom')], [new TypeError('bad')]])('rethrows %p', (error) => {
  expect(() => rethrow(error)).toThrow(error);
});

// Rows of one error get the same name from Bun, and the same id as the rows above.
const reused = new Error('boom');
test.each([[reused], [reused]])('rethrows %p', (error) => {
  expect(() => rethrow(error)).toThrow(error);
});

// Tests with the same name are told apart by their order: only the first one rethrows.
test('repeats', () => {
  expect(() => rethrow(new Error('x'))).toThrow();
});
test('repeats', () => {
  expect(true).toBe(true);
});
