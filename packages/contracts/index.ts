import { z } from 'zod';
export const sequence = z
  .string()
  .regex(/^(0|[1-9]\d*)$/)
  .transform(Number)
  .pipe(z.number().int().nonnegative());
export const buckets = ['0-5', '6-10', '11+'] as const;
export const prediction = z
  .object({
    innings: z.int().min(1).max(2),
    over: z.int().min(1).max(20),
    bucket: z.enum(buckets),
    cycleId: z.int().positive().optional(),
  })
  .strict();
