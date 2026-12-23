import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  repositories: vi.fn(),
  sigmahq: vi.fn(),
  addRepository: vi.fn(),
  updateRepository: vi.fn(),
  removeRepository: vi.fn(),
  runs: vi.fn(),
  changes: vi.fn(),
  change: vi.fn(),
  decide: vi.fn(),
  updateSigmaHQ: vi.fn(),
  listPacks: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/api/sigma-sources', () => ({ sourcesAPI: h }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: async () => ({ projects: [] }) } }));
vi.mock('$lib/stores/toast', () => ({ toastStore: { success: vi.fn(), error: vi.fn() } }));

vi.mock('$lib/api/detection-packs', () => ({ detectionPacksAPI: { listPacks: h.listPacks } }));

import Sources from './+page.svelte';
import Changes from './changes/+page.svelte';
import { page } from '$app/state';
import { organizationStore } from '$lib/stores/organization';

const status = {
  updateMode: 'review', initialState: 'test', lastCheckedAt: null, lastSuccessAt: null, nextCheckAt: null,
  syncing: false, problem: null, failingSince: null, waitingRunId: null,
  rules: { total: 12, running: 8, removed: 0 },
};
const repo = {
  ...status, id: 'repo-1', name: 'Our rules', url: 'https://git.example.com/soc/rules.git', branch: null,
  folder: '', projectId: null, enabled: true, credentials: null, currentCommit: null, pinnedCommit: null,
  waitingRunId: 'run-1',
};

function signIn(role: 'owner' | 'member') {
  organizationStore.setCurrentOrganization({
    id: 'org-1', name: 'Acme', slug: 'acme', ownerId: 'u', role, retentionDays: 90,
    createdAt: new Date(), updatedAt: new Date(),
  });
}
const at = (path: string) => ((page as { url: URL }).url = new URL(`http://localhost${path}`));

beforeEach(() => {
  localStorage.clear();
  Object.values(h).forEach((m) => m.mockReset());
  signIn('owner');
  h.repositories.mockResolvedValue({ repositories: [repo], encryptionAvailable: false });
  h.sigmahq.mockResolvedValue({ sigmahq: { ...status, currentRelease: null, pinnedRelease: null, releases: [] } });
  h.runs.mockResolvedValue({
    runs: [{
      id: 'run-1', repositoryId: 'repo-1', commitHash: 'abc', state: 'waiting', applying: false, success: true,
      added: 0, changed: 1, removed: 0, invalid: 0, startedAt: '2026-12-20T10:00:00.000Z',
    }],
  });
  h.changes.mockResolvedValue({
    changes: [{ id: '7', kind: 'changed', path: 'web/a.yml', previousPath: null, title: 'Scanner', ruleId: 'r1', message: null }],
    total: 1,
  });
  h.change.mockResolvedValue({ change: { beforeYaml: 'level: low\n', afterYaml: 'level: high\n' } });
  h.addRepository.mockResolvedValue({ repository: repo });
  h.updateRepository.mockResolvedValue({ repository: repo });
  h.decide.mockResolvedValue({ success: true });
  h.updateSigmaHQ.mockResolvedValue({});
  h.listPacks.mockResolvedValue({ packs: [{ id: 'p', enabled: true, category: 'security', generatedRulesCount: 5 }] });
});

async function choose(row: string, action: string) {
  await fireEvent.keyDown(await screen.findByRole('button', { name: `Actions for ${row}` }), { key: 'Enter' });
  await fireEvent.click(await screen.findByRole('menuitem', { name: action }));
}

describe('rule sources page', () => {
  it('is one list of SigmaHQ, packs and repositories, with the last result in words', async () => {
    h.repositories.mockResolvedValue({
      repositories: [{ ...repo, waitingRunId: null, lastSuccessAt: '2026-12-20T10:00:00.000Z' }], encryptionAvailable: true,
    });
    at('/dashboard/security/rules/sources');
    render(Sources);
    expect(await screen.findByText('3 sources')).toBeInTheDocument();
    expect(await screen.findByText('1 rule changes')).toBeInTheDocument();
    expect(await screen.findByText('1 pack on')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'SigmaHQ' })).toHaveAttribute('href', '/dashboard/security/rules/sources/changes?source=sigmahq');
  });

  it('changes only what was changed in the settings of SigmaHQ', async () => {
    at('/dashboard/security/rules/sources');
    render(Sources);
    await choose('SigmaHQ', 'Settings');
    await fireEvent.input(await screen.findByLabelText('Stay on release (optional)'), { target: { value: 'r2026-12-01' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(h.updateSigmaHQ).toHaveBeenCalledWith('org-1', { pinnedRelease: 'r2026-12-01' }));
  });

  const old = 'a'.repeat(40);
  const now = 'b'.repeat(40);

  it('pins a repository to a commit from its edit dialog', async () => {
    h.repositories.mockResolvedValue({ repositories: [{ ...repo, currentCommit: now }], encryptionAvailable: true });
    at('/dashboard/security/rules/sources');
    render(Sources);
    await choose('Our rules', 'Edit');
    const field = (await screen.findByLabelText('Stay on commit (optional)')) as HTMLInputElement;
    await fireEvent.input(field, { target: { value: 'abc' } });
    const save = () => within(screen.getByRole('dialog')).getByRole('button', { name: 'Save' });
    await fireEvent.click(save());
    await waitFor(() => expect(field).toHaveAttribute('aria-invalid', 'true'));
    expect(field).toHaveAccessibleDescription('Enter the full id of the commit, 40 characters.');
    expect(document.activeElement).toBe(field);
    expect(h.updateRepository).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('button', { name: /Use the current commit, bbbbbbbb/ }));
    await fireEvent.click(save());
    await waitFor(() => expect(h.updateRepository).toHaveBeenCalled());
    expect(h.updateRepository.mock.calls[0][2]).toMatchObject({ pinnedCommit: now });
  });

  it('shows where a pinned repository stays and goes back to the branch', async () => {
    h.repositories.mockResolvedValue({
      repositories: [{ ...repo, currentCommit: old, pinnedCommit: old }], encryptionAvailable: true,
    });
    at('/dashboard/security/rules/sources');
    render(Sources);
    await choose('Our rules', 'Follow the branch again');
    await waitFor(() => expect(h.updateRepository).toHaveBeenCalledWith('repo-1', 'org-1', { pinnedCommit: null }));
  });

  it('shows the commit of each sync and the one before it', async () => {
    const run = (await h.runs()).runs[0];
    h.runs.mockResolvedValue({ runs: [{ ...run, commitHash: now, previousCommit: old }] });
    at('/dashboard/security/rules/sources/changes?source=repo-1');
    render(Changes);
    expect(await screen.findByTitle(now)).toHaveTextContent('bbbbbbbb');
    expect(screen.getByTitle(old)).toHaveTextContent('aaaaaaaa');
  });

  it('shows what waits and how to make a key, and offers no token without one', async () => {
    at('/dashboard/security/rules/sources');
    render(Sources);
    expect(await screen.findByRole('link', { name: 'Review changes' })).toHaveAttribute(
      'href', '/dashboard/security/rules/sources/changes?source=repo-1&run=run-1'
    );
    expect(screen.getByRole('note')).toHaveTextContent('openssl rand -base64 32');

    await fireEvent.click(screen.getByRole('button', { name: 'Add repository' }));
    await screen.findByLabelText('Address');
    expect(screen.queryByLabelText('Access token')).toBeNull();
  });

  it('sends the token once and never shows a saved one', async () => {
    h.repositories.mockResolvedValue({
      repositories: [{ ...repo, credentials: { username: null, readable: true } }],
      encryptionAvailable: true,
    });
    at('/dashboard/security/rules/sources');
    render(Sources);
    await choose('Our rules', 'Edit');
    const field = (await screen.findByLabelText('New token')) as HTMLInputElement;
    expect(field.value).toBe('');
    expect(field.type).toBe('password');

    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Add repository' }));
    await fireEvent.input(await screen.findByLabelText('Name'), { target: { value: 'Two' } });
    await fireEvent.input(screen.getByLabelText('Address'), { target: { value: 'https://git.example.com/two.git' } });
    await fireEvent.input(screen.getByLabelText('Access token'), { target: { value: 's3cret' } });
    await fireEvent.submit(screen.getByLabelText('Name').closest('form')!);
    await waitFor(() => expect(h.addRepository).toHaveBeenCalled());
    expect(h.addRepository.mock.calls[0][1]).toMatchObject({ token: 's3cret', updateMode: 'review', initialState: 'test' });
    expect(document.body.innerHTML).not.toContain('s3cret');
  });

  describe('the dialog of a repository', () => {
    const type = (label: string, value: string) => fireEvent.input(screen.getByLabelText(label), { target: { value } });
    const add = () => fireEvent.submit(screen.getByLabelText('Address').closest('form')!);

    async function openAdd(repositories: unknown[] = []) {
      h.repositories.mockResolvedValue({ repositories, encryptionAvailable: true });
      at('/dashboard/security/rules/sources');
      render(Sources);
      await screen.findByText(/^\d sources$/);
      await fireEvent.click(screen.getByRole('button', { name: 'Add repository' }));
      await screen.findByLabelText('Address');
    }

    it('says beside each field what is wrong, and moves to the first', async () => {
      await openAdd();
      await type('Address', 'git@github.com:acme/rules.git');
      await type('Folder (optional)', '../etc');
      expect(screen.getByLabelText('Address')).not.toHaveAccessibleDescription(/SSH/);
      await add();
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Address')));
      expect(screen.getByLabelText('Address')).toHaveAccessibleDescription('This is an SSH address. Use the one that starts with https://.');
      expect(screen.getByLabelText('Name')).toHaveAccessibleDescription('Enter a name.');
      expect(screen.getByLabelText('Folder (optional)')).toHaveAttribute('aria-invalid', 'true');
      expect(h.addRepository).not.toHaveBeenCalled();
    });

    it('takes the name from the address until someone writes one', async () => {
      await openAdd();
      const name = screen.getByLabelText('Name') as HTMLInputElement;
      await type('Address', 'https://github.com/acme/detections.git');
      expect(name.value).toBe('detections');
      await type('Name', 'Ours');
      await type('Address', 'https://github.com/acme/other.git');
      expect(name.value).toBe('Ours');
    });

    it('shows a refusal of the server at the address and keeps what was typed', async () => {
      h.addRepository.mockRejectedValue(Object.assign(new Error('This repository is already connected with the same branch and folder'), { status: 409 }));
      await openAdd();
      await type('Address', 'https://github.com/acme/rules.git');
      await add();
      await waitFor(() => expect(screen.getByLabelText('Address')).toHaveAccessibleDescription(/already connected/));
      expect(screen.getByLabelText('Address')).toHaveValue('https://github.com/acme/rules.git');
    });

    it('asks for the token again when the address changes, and saves a user name changed on its own', async () => {
      const saved = { ...repo, credentials: { username: 'bot', readable: true } };
      h.repositories.mockResolvedValue({ repositories: [saved], encryptionAvailable: true });
      at('/dashboard/security/rules/sources');
      render(Sources);
      await choose('Our rules', 'Edit');
      await screen.findByLabelText('Address');
      await type('Address', 'https://git.example.com/soc/new.git');
      await add();
      await waitFor(() => expect(screen.getByLabelText('New token')).toHaveAccessibleDescription(/The address has changed/));
      await type('Address', saved.url);
      await type('User name for the token (optional)', 'other');
      await add();
      await waitFor(() => expect(h.updateRepository).toHaveBeenCalled());
      expect(h.updateRepository.mock.calls[0][2]).toMatchObject({ username: 'other' });
      expect(h.updateRepository.mock.calls[0][2]).not.toHaveProperty('token');
    });

    it('follows a new repository until its first sync, without a reload', async () => {
      await openAdd();
      const added = { ...repo, waitingRunId: null };
      h.repositories.mockResolvedValue({ repositories: [added], encryptionAvailable: true });
      await type('Address', 'https://github.com/acme/rules.git');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        await add();
        await vi.advanceTimersByTimeAsync(100);
        expect(screen.getByText('Waiting for the first sync')).toBeInTheDocument();
        h.repositories.mockResolvedValue({ repositories: [{ ...added, syncing: true }], encryptionAvailable: true });
        await vi.advanceTimersByTimeAsync(5100);
        expect(screen.getByText(/Syncing now/)).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('gives members nothing to change', async () => {
    signIn('member');
    at('/dashboard/security/rules/sources');
    render(Sources);
    expect(await screen.findByRole('link', { name: 'See changes' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add repository' })).toBeNull();
    await fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Our rules' }), { key: 'Enter' });
    expect((await screen.findAllByRole('menuitem')).map((i) => i.textContent?.trim())).toEqual(['See its changes']);
  });
});

describe('changes of a sync', () => {
  beforeEach(() => at('/dashboard/security/rules/sources/changes?source=repo-1&run=run-1'));

  it('shows the difference before anything is decided', async () => {
    render(Changes);
    await fireEvent.click(await screen.findByRole('button', { name: 'Show the difference for Scanner' }));
    expect(await screen.findByText(/severity from low to high/)).toBeInTheDocument();
    expect(screen.getByText('This rule will be updated. Your own changes to it stay.')).toBeInTheDocument();
    expect(h.decide).not.toHaveBeenCalled();
  });

  it('asks before accepting', async () => {
    render(Changes);
    await fireEvent.click(await screen.findByRole('button', { name: 'Accept changes' }));
    expect(h.decide).not.toHaveBeenCalled();
    await fireEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(h.decide).toHaveBeenCalledWith('run-1', 'org-1', 'accept'));
  });

  it('lets members read but not decide', async () => {
    signIn('member');
    render(Changes);
    expect(await screen.findByText('An owner or admin accepts or dismisses them.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept changes' })).toBeNull();
  });
});
