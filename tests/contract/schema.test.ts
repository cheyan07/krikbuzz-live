import { test, expect } from 'vitest';
import { sequence, prediction } from '../../packages/contracts/index.js';
test.each(['-1', '1.2', '1e2', 'NaN', '9007199254740992', ''])('rejects unsafe cursor %s', (s) => {
  expect(sequence.safeParse(s).success).toBe(false);
});
test('contract accepts zero cursor and exact prediction shape', () => {
  expect(sequence.parse('0')).toBe(0);
  const body = { innings: 1, over: 5, bucket: '6-10' };
  expect(prediction.parse(body)).toEqual(body);
  expect(prediction.safeParse({ ...body, bucket: '6+' }).success).toBe(false);
});
