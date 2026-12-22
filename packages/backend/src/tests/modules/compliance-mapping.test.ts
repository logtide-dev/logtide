import { describe, it, expect } from 'vitest';
import { COMPLIANCE_FRAMEWORKS } from '@logtide/shared';
import { CONTROLS, proposedControls, themesOf } from '../../modules/compliance/mapping.js';

describe('compliance mapping', () => {
  it('has controls with unique identifiers and a short line each, for every framework', () => {
    for (const { id } of COMPLIANCE_FRAMEWORKS) {
      const controls = CONTROLS[id];
      expect(new Set(controls.map((c) => c.id)).size).toBe(controls.length);
      for (const control of controls) {
        expect(control.description.length).toBeGreaterThan(0);
        expect(control.description.length).toBeLessThan(100);
        expect(control.themes.length).toBeGreaterThan(0);
      }
    }
  });

  it('reads what a rule watches from its techniques, sub-techniques and old identifiers too', () => {
    expect(themesOf(['T1110.001'])).toContain('authentication');
    expect(themesOf(['T1562.001'])).toContain('logging');
    expect(themesOf(['T1505.003'])).toContain('malware');
    expect(themesOf(['T9999'])).toEqual(new Set());
  });

  it('proposes the controls a rule helps with and no others', () => {
    const proposed = proposedControls('iso27001', ['T1110']);
    expect(proposed).toContain('A.8.5');
    expect(proposed).toContain('A.8.16');
    expect(proposed).not.toContain('A.8.7');
    expect(proposedControls('pci-dss', [])).toEqual([]);
  });
});
