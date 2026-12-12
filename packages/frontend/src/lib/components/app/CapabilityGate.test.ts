import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';

const h = vi.hoisted(() => ({ listCapabilities: vi.fn(), getAuthConfig: vi.fn() }));
vi.mock('$lib/api/capabilities', () => ({ listCapabilities: h.listCapabilities }));
vi.mock('$lib/api/auth', () => ({ authAPI: { getAuthConfig: h.getAuthConfig } }));
vi.mock('$lib/api/organizations', () => ({ organizationsAPI: { createUpgradeHandoff: vi.fn() } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/stores/organization', async () => {
  const { writable } = await import('svelte/store');
  return { currentOrganization: writable({ id: 'org1', name: 'Org', role: 'member' }) };
});

import { capabilitiesStore } from '$lib/stores/capabilities';
import CapabilityGate from './CapabilityGate.svelte';

const children = createRawSnippet(() => ({ render: () => '<div data-testid="content">content</div>' }));

beforeEach(() => {
  capabilitiesStore.reset();
  h.listCapabilities.mockReset();
  h.getAuthConfig.mockResolvedValue({});
});

describe('CapabilityGate', () => {
  it('shows a loading state, then the content when enabled', async () => {
    let resolve!: (v: unknown) => void;
    h.listCapabilities.mockImplementation(() => new Promise((r) => (resolve = r)));
    render(CapabilityGate, { capability: 'errors.enabled', feature: 'Error tracking', children });
    expect(screen.queryByTestId('content')).toBeNull();
    expect(screen.queryByTestId('feature-locked')).toBeNull();
    resolve({ 'errors.enabled': { kind: 'boolean', enabled: true } });
    expect(await screen.findByTestId('content')).toBeInTheDocument();
  });

  it('shows the locked panel and never the content when disabled', async () => {
    h.listCapabilities.mockResolvedValue({ 'errors.enabled': { kind: 'boolean', enabled: false } });
    render(CapabilityGate, { capability: 'errors.enabled', feature: 'Error tracking', children });
    expect(await screen.findByTestId('feature-locked')).toBeInTheDocument();
    expect(screen.queryByTestId('content')).toBeNull();
  });

  it('shows the content when the capabilities request fails', async () => {
    h.listCapabilities.mockRejectedValue(new Error('boom'));
    render(CapabilityGate, { capability: 'errors.enabled', feature: 'Error tracking', children });
    await waitFor(() => expect(screen.getByTestId('content')).toBeInTheDocument());
  });
});
