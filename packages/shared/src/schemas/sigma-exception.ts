import { z } from 'zod';

const IPV4 = z.ipv4();
const IPV6 = z.ipv6();

function isAddressOrRange(value: string): boolean {
  const [address, bits, ...rest] = value.trim().split('/');
  if (rest.length > 0) return false;
  const width = IPV4.safeParse(address).success ? 32 : IPV6.safeParse(address).success ? 128 : 0;
  if (width === 0) return false;
  return bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= width);
}

const FIELD_REGEX = /^[A-Za-z_][A-Za-z0-9_.\-]{0,127}$/;

export const exceptionOperatorSchema = z.enum(['equals', 'contains', 'in', 'cidr']);

export const exceptionConditionSchema = z
  .object({
    field: z.string().regex(FIELD_REGEX, 'Invalid field name'),
    operator: exceptionOperatorSchema,
    values: z.array(z.string().min(1).max(500)).min(1).max(50),
  })
  .superRefine((cond, ctx) => {
    if (cond.operator === 'cidr') {
      cond.values.forEach((value, i) => {
        if (!isAddressOrRange(value)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['values', i], message: 'Not an IP address or range' });
        }
      });
      return;
    }
    if (cond.operator !== 'in' && cond.values.length !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['values'],
        message: `Operator "${cond.operator}" takes exactly one value`,
      });
    }
  });

const conditionsSchema = z.array(exceptionConditionSchema).min(1).max(5);

export const createExceptionSchema = z.object({
  conditions: conditionsSchema,
  reason: z.string().max(500).optional(),
  expiresAt: z
    .string()
    .datetime({ offset: true })
    .refine((v) => new Date(v).getTime() > Date.now(), {
      message: 'Expiry must be in the future',
    })
    // Null: never. Left out: EXCEPTION_DAYS from now.
    .nullable()
    .optional(),
});

/** Only the fields sent change; null clears the reason or the expiry. */
export const updateExceptionSchema = z.object({
  conditions: conditionsSchema.optional(),
  reason: z.string().max(500).nullable().optional(),
  expiresAt: createExceptionSchema.shape.expiresAt,
});

export type UpdateExceptionInput = z.infer<typeof updateExceptionSchema>;
export type ExceptionConditionInput = z.infer<typeof exceptionConditionSchema>;
export type CreateExceptionInput = z.infer<typeof createExceptionSchema>;
