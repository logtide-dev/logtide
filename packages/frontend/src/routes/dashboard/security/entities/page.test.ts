import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ settings: vi.fn(), entities: vi.fn(), getProjects: vi.fn() }));
vi.mock('$lib/api/risk', () => ({ riskAPI: h }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: h.getProjects } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

import Page from './+page.svelte';
import { organizationStore } from '$lib/stores/organization';
import { page } from '$app/state';
import { goto } from '$app/navigation';

const settings = (on: boolean) => ({
  entitiesEnabled: on,
  usersEnabled: false,
  canChangeEntities: true,
  canChangeUsers: false,
  canSeeUsers: true,
});

beforeEach(() => {
  localStorage.clear();
  Object.values(h).forEach((m) => m.mockReset());
  h.getProjects.mockResolvedValue({ projects: [{ id: 'p1', name: 'Shop' }] });
  h.settings.mockResolvedValue(settings(true));
  h.entities.mockResolvedValue({ entities: [], total: 0, truncated: false });
  (page as { url: URL }).url = new URL('http://localhost/dashboard/security/entities');
  organizationStore.clear();
  organizationStore.setCurrentOrganization({ id: 'org-1', name: 'Acme', slug: 'acme', role: 'admin' } as never);
});

describe('entities list', () => {
  it('says how the score moved in words and pages through thousands', async () => {
    (page as { url: URL }).url = new URL('http://localhost/dashboard/security/entities?page=3');
    h.entities.mockResolvedValue({
      total: 4200,
      truncated: true,
      entities: [
        {
          projectId: 'p1',
          type: 'ip',
          value: '203.0.113.7',
          score: 130,
          previousScore: 40,
          threshold: 100,
          excluded: false,
          tactics: ['credential_access', 'persistence'],
          detections: 12,
          lastDetectionAt: '2026-12-22T01:00:00Z',
          incidentId: 'i1',
        },
      ],
    });
    render(Page);
    await waitFor(() => expect(screen.getByText('Up 90')).toBeInTheDocument());
    expect(screen.getByText('130 points').closest('p')).toHaveTextContent('130 points, incident at 100');
    expect(screen.getByText('+1').closest('p')).toHaveAttribute('title', 'Credential access, Persistence');
    expect(screen.getByText(/12 detections, last/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open incident' })).toHaveAttribute('href', '/dashboard/incidents/i1');
    expect(screen.getByText('4,200 entities')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '203.0.113.7' })).toHaveAttribute(
      'href',
      '/dashboard/security/entities/detail?type=ip&value=203.0.113.7&projectId=p1',
    );
    expect(h.entities).toHaveBeenCalledWith(expect.objectContaining({ limit: 50, offset: 100 }));
    expect(screen.getByText('101 to 150 of 4,200')).toBeInTheDocument();
    expect(screen.getByText(/come from the newest 100,000/)).toBeInTheDocument();
  });

  it('explains the score when it is off', async () => {
    h.settings.mockResolvedValue(settings(false));
    render(Page);
    await waitFor(() => expect(screen.getByText('The risk score is off')).toBeInTheDocument());
    expect(screen.getByRole('link', { name: 'Turn it on' })).toBeInTheDocument();
  });

  it('searches by address once typing pauses, from the first page', async () => {
    (page as { url: URL }).url = new URL('http://localhost/dashboard/security/entities?page=3&type=ip');
    render(Page);
    const box = await screen.findByRole('searchbox', { name: 'Search by address, host or user' });
    await fireEvent.input(box, { target: { value: '203.0' } });
    await waitFor(() => expect(goto).toHaveBeenCalledWith('?type=ip&q=203.0', expect.anything()));
    expect(screen.getByRole('button', { name: 'Remove filter Type: IP address' })).toBeInTheDocument();
  });
});
