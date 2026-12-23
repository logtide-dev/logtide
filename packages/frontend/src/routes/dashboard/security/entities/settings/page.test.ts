import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  settings: vi.fn(),
  saveSettings: vi.fn(),
  groups: vi.fn(),
  createGroup: vi.fn(),
  updateGroup: vi.fn(),
  deleteGroup: vi.fn(),
}));
vi.mock('$lib/api/risk', () => ({ riskAPI: h }));

import Page from './+page.svelte';
import { organizationStore } from '$lib/stores/organization';

const settings = (owner: boolean) => ({
  entitiesEnabled: false,
  usersEnabled: false,
  canChangeEntities: true,
  canChangeUsers: owner,
  canSeeUsers: true,
});

beforeEach(() => {
  localStorage.clear();
  Object.values(h).forEach((m) => m.mockReset());
  h.settings.mockResolvedValue(settings(true));
  h.groups.mockResolvedValue([]);
  h.saveSettings.mockResolvedValue({});
  h.createGroup.mockResolvedValue({});
  organizationStore.clear();
  organizationStore.setCurrentOrganization({ id: 'org-1', name: 'Acme', slug: 'acme', role: 'owner' } as never);
});

describe('score settings', () => {
  it('turns the score of users on only after saying what it means for people', async () => {
    render(Page);
    await fireEvent.click(await screen.findByRole('button', { name: 'Turn on for users' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('assessment of people');
    expect(h.saveSettings).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on for users' }));
    await waitFor(() => expect(h.saveSettings).toHaveBeenCalledWith('org-1', { usersEnabled: true }));
  });

  it('leaves the switch of users to owners', async () => {
    h.settings.mockResolvedValue(settings(false));
    render(Page);
    await waitFor(() => expect(screen.getByText('Only an owner of the organization can change this.')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Turn on for users' })).not.toBeInTheDocument();
  });

  it('creates a group with its own line', async () => {
    render(Page);
    await fireEvent.click(await screen.findByRole('button', { name: 'New group' }));
    const form = await screen.findByRole('form', { name: 'New group' });
    await fireEvent.input(within(form).getByLabelText('Name'), { target: { value: 'Admins' } });
    await fireEvent.input(within(form).getByLabelText(/Members/), { target: { value: '10.0.0.1\n10.0.1.0/24' } });
    await fireEvent.click(within(form).getByRole('button', { name: 'Save group' }));
    await waitFor(() =>
      expect(h.createGroup).toHaveBeenCalledWith('org-1', {
        name: 'Admins',
        entityType: 'ip',
        members: ['10.0.0.1', '10.0.1.0/24'],
        threshold: 50,
        excluded: false,
      }),
    );
  });

  it('says what a group changes and deletes it from its menu', async () => {
    h.groups.mockResolvedValue([{ id: 'g1', name: 'Scanners', entityType: 'ip', members: ['10.0.0.1'], threshold: null, excluded: true }]);
    h.deleteGroup.mockResolvedValue(null);
    render(Page);
    expect(await screen.findByText('Left out of the score')).toBeInTheDocument();
    await fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for group Scanners' }), { key: 'Enter' });
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('scored again');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(h.deleteGroup).toHaveBeenCalledWith('org-1', 'g1'));
  });
});
