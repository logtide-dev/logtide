import { describe, it, expect } from 'vitest';
import { serviceColorVar, serviceColorToken } from './trace-tree';

describe('serviceColorVar', () => {
  const services = ['a', 'b', 'c'];

  it('returns a token based hsl colour', () => {
    expect(serviceColorVar('a', services)).toMatch(/^hsl\(var\(--[a-z0-9-]+\)\)$/);
  });

  it('is stable per service and distinct for the first services', () => {
    expect(serviceColorVar('b', services)).toBe(serviceColorVar('b', services));
    expect(new Set(services.map((s) => serviceColorVar(s, services))).size).toBe(3);
  });

  it('gives the first eight services eight different palette tokens', () => {
    const eight = Array.from({ length: 8 }, (_, i) => `s${i}`);
    const tokens = eight.map((s) => serviceColorToken(s, eight));
    expect(tokens).toEqual(Array.from({ length: 8 }, (_, i) => `--trace-${i + 1}`));
    expect(new Set(tokens).size).toBe(8);
    expect(eight.map((s) => serviceColorVar(s, eight))[0]).toBe('hsl(var(--trace-1))');
  });

  it('cycles when there are more services than tokens', () => {
    const many = Array.from({ length: 12 }, (_, i) => `svc-${i}`);
    const colors = many.map((s) => serviceColorVar(s, many));
    expect(colors[0]).toBe(colors[8]);
    expect(serviceColorVar('unknown', many)).toMatch(/^hsl\(var\(--/);
  });
});
