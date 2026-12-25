import { buckets } from './index.js';
export type Bucket = (typeof buckets)[number];
export function points(bucket: Bucket, runs: number) {
  const actual = runs <= 5 ? 0 : runs <= 10 ? 1 : 2;
  return [10, 3, 0][Math.abs(buckets.indexOf(bucket) - actual)];
}
