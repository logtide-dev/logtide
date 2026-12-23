import { describe, it, expect } from 'vitest';
import { csvField } from './csv';

describe('csvField', () => {
  it('writes a cell that starts like a formula as text, also after blanks', () => {
    for (const cell of ['=1+1', '  =1+1', '\n=1+1', '＝1+1', '@SUM(A1)']) {
      expect(csvField(cell).replace(/^"/, ''), JSON.stringify(cell)).toMatch(/^'/);
    }
  });

  it('leaves ordinary text as it was', () => {
    expect(csvField('plain text')).toBe('plain text');
    expect(csvField('a = b')).toBe('a = b');
  });
});
