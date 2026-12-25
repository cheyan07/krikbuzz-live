import { test, expect } from 'vitest';
import { points } from '../packages/contracts/points.js';
import { buckets } from '../packages/contracts/index.js';
test.each([
  [0, [10, 3, 0]],
  [5, [10, 3, 0]],
  [6, [3, 10, 3]],
  [10, [3, 10, 3]],
  [11, [0, 3, 10]],
] as const)('scores over of %i', (runs, expected) =>
  expect(buckets.map((b) => points(b, runs))).toEqual(expected),
);
