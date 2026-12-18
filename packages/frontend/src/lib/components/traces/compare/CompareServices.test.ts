import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/svelte';
import CompareServices from './CompareServices.svelte';

describe('CompareServices', () => {
  const rows = [
    { service: 'small', selfMsA: 10, selfMsB: 12, deltaMs: 2 },
    { service: 'faster', selfMsA: 100, selfMsB: 40, deltaMs: -60 },
    { service: 'slower', selfMsA: 20, selfMsB: 50, deltaMs: 30 },
  ];

  it('orders services by absolute delta', () => {
    const { container } = render(CompareServices, { rows, serviceOrder: ['faster', 'slower', 'small'] });
    const names = [...container.querySelectorAll('[data-service-row] td:first-child')].map((c) => c.textContent?.trim());
    expect(names).toEqual(['faster', 'slower', 'small']);
  });

  it('shows time in A, in B and the signed delta', () => {
    const { container } = render(CompareServices, { rows, serviceOrder: [] });
    const first = container.querySelector('[data-service-row]')!;
    const cells = [...first.querySelectorAll('td')].map((c) => c.textContent?.trim());
    expect(cells).toEqual(['faster', '100ms', '40ms', '-60ms']);
  });

  it('has column headers for assistive technology', () => {
    const { getByRole } = render(CompareServices, { rows, serviceOrder: [] });
    for (const name of ['Service', 'In A', 'In B', 'Delta']) expect(getByRole('columnheader', { name })).toBeTruthy();
  });
});
