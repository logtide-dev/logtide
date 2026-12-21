import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';

vi.mock('$app/state', async () => await import('./__stubs__/reactive-page.svelte'));

import { page } from './__stubs__/reactive-page.svelte';
import BoundaryHarness from './__stubs__/BoundaryHarness.svelte';

async function goto(path: string) {
  page.url = new URL(path, 'http://localhost');
  await tick();
  await tick();
}

describe('ResetOnNavigate', () => {
  beforeEach(() => {
    page.url = new URL('http://localhost/dashboard/logs');
  });

  it('shows the next page after leaving the one that failed', async () => {
    render(BoundaryHarness, { props: { broken: { paths: ['/dashboard/logs'] } } });
    expect(screen.getByText('failed')).toBeInTheDocument();
    await goto('/dashboard/alerts');
    expect(screen.getByText('content of /dashboard/alerts')).toBeInTheDocument();
    expect(screen.queryByText('failed')).toBeNull();
  });

  it('keeps the error when only the query string changes', async () => {
    const broken = { paths: ['/dashboard/logs'] };
    render(BoundaryHarness, { props: { broken } });
    broken.paths = [];
    await goto('/dashboard/logs?q=x');
    expect(screen.getByText('failed')).toBeInTheDocument();
  });

  it('shows the error again when the next page fails too, then recovers', async () => {
    render(BoundaryHarness, { props: { broken: { paths: ['/dashboard/logs', '/dashboard/alerts'] } } });
    await goto('/dashboard/alerts');
    expect(screen.getByText('failed')).toBeInTheDocument();
    await goto('/dashboard/traces');
    expect(screen.getByText('content of /dashboard/traces')).toBeInTheDocument();
  });
});
