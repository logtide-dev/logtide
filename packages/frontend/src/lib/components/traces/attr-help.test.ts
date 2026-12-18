import { describe, it, expect } from 'vitest';
import { validateAttr } from './attr';
import { ATTR_EXAMPLES } from './attr-help';

describe('attribute filter help', () => {
  it.each(ATTR_EXAMPLES)('$example is accepted as one clause', ({ example }) => {
    const result = validateAttr(example);
    expect(result.error).toBe('');
    expect(result.chips).toHaveLength(1);
  });
});
