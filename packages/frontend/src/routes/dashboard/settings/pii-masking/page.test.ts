import { chooseRowAction, openRowMenu } from '$lib/test-utils/row-menu';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  listRules: vi.fn(),
  createRule: vi.fn(),
  updateRule: vi.fn(),
  deleteRule: vi.fn(),
  testMasking: vi.fn(),
  getProjects: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock('$app/navigation', () => ({ goto: h.goto }));
vi.mock('$lib/api/pii-masking', () => ({
  piiMaskingAPI: {
    listRules: h.listRules,
    createRule: h.createRule,
    updateRule: h.updateRule,
    deleteRule: h.deleteRule,
    testMasking: h.testMasking,
  },
}));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: h.getProjects } }));
vi.mock('$lib/stores/toast', () => ({ toastStore: h.toast }));

import Page from './+page.svelte';
import { chooseSelectOption } from '$lib/test-utils/select-field';
import { authStore } from '$lib/stores/auth';
import { organizationStore } from '$lib/stores/organization';

const org = (role: 'owner' | 'admin' | 'member') => ({
  id: 'org-1',
  name: 'Acme',
  slug: 'acme',
  ownerId: 'user-1',
  role,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
});

const rule = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  organizationId: 'org-1',
  projectId: null,
  name: 'custom_id',
  displayName: 'Custom ID',
  description: null,
  patternType: 'custom',
  regexPattern: '\\d+',
  fieldNames: [],
  action: 'redact',
  enabled: true,
  priority: 50,
  isBuiltIn: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

describe('PII masking page', () => {
  beforeEach(() => {
    localStorage.clear();
    Object.values(h).forEach((m) => {
      if (typeof m === 'function') m.mockReset();
    });
    h.toast.success.mockReset();
    h.toast.error.mockReset();
    h.toast.warning.mockReset();
    h.listRules.mockResolvedValue([rule()]);
    h.getProjects.mockResolvedValue({
      projects: [
        { id: 'p1', name: 'Checkout' },
        { id: 'p2', name: 'Billing' },
      ],
    });
    h.createRule.mockResolvedValue(rule());
    h.deleteRule.mockResolvedValue(undefined);
    h.updateRule.mockResolvedValue(rule());
    h.testMasking.mockResolvedValue({ message: 'x', metadata: {}, maskedFields: ['a'] });
    authStore.setAuth({ id: 'user-1', email: 'a@b.c', name: 'Test User' }, 'token-1');
    organizationStore.clear();
    organizationStore.setCurrentOrganization(org('owner') as never);
  });

  it('has the header scoped to the organization', async () => {
    render(Page);
    await screen.findByText('Custom ID');
    expect(screen.getByRole('heading', { level: 1, name: 'PII masking' })).toBeInTheDocument();
    expect(screen.getByText('Applies to: Organization')).toBeInTheDocument();
  });

  it('selecting a project reloads rules with that projectId', async () => {
    render(Page);
    await screen.findByText('Custom ID');
    expect(h.listRules).toHaveBeenLastCalledWith('org-1', undefined);
    await chooseSelectOption(screen.getByLabelText('Applies to:'), 'Checkout');
    await waitFor(() => expect(h.listRules).toHaveBeenLastCalledWith('org-1', 'p1'));
  });

  async function fillAndCreate() {
    await fireEvent.click(await screen.findByRole('button', { name: /Add rule/ }));
    await fireEvent.input(screen.getByLabelText('Name *'), { target: { value: 'my_rule' } });
    await fireEvent.input(screen.getByLabelText('Display name *'), { target: { value: 'My rule' } });
    await fireEvent.input(screen.getByLabelText('Regex pattern'), { target: { value: 'x+' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Create rule' }));
    await waitFor(() => expect(h.createRule).toHaveBeenCalledTimes(1));
    return h.createRule.mock.calls[0][1];
  }

  it('Add rule while a project is selected sends projectId', async () => {
    render(Page);
    await screen.findByText('Custom ID');
    await chooseSelectOption(screen.getByLabelText('Applies to:'), 'Checkout');
    await waitFor(() => expect(h.listRules).toHaveBeenLastCalledWith('org-1', 'p1'));
    const input = await fillAndCreate();
    expect(input.projectId).toBe('p1');
  });

  it('All projects sends no projectId', async () => {
    render(Page);
    await screen.findByText('Custom ID');
    const input = await fillAndCreate();
    expect('projectId' in input).toBe(false);
  });

  it('scope badge shows Project for rows with projectId', async () => {
    h.listRules.mockResolvedValue([
      rule({ id: 'r1', displayName: 'Org rule' }),
      rule({ id: 'r2', displayName: 'Proj rule', projectId: 'p1' }),
    ]);
    render(Page);
    await screen.findByText('Proj rule');
    const badges = screen.getAllByTestId('rule-scope').map((b) => b.textContent?.trim());
    expect(badges).toEqual(['Organization', 'Project']);
  });

  it('member sees notice and no Add rule button', async () => {
    organizationStore.setCurrentOrganization(org('member') as never);
    render(Page);
    await screen.findByText('Custom ID');
    expect(screen.getByTestId('read-only-notice').textContent).toContain('PII masking rules');
    expect(screen.queryByRole('button', { name: /Add rule/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Actions for Custom ID' })).toBeNull();
    // The test panel stays usable.
    expect(screen.getByRole('button', { name: 'Test masking' })).not.toBeDisabled();
  });

  it('callout mentions new data only, spans, and rejected records', async () => {
    render(Page);
    const callout = await screen.findByTestId('pii-callouts');
    expect(callout.textContent).toContain('Rules apply to new data only. Existing logs are not changed.');
    expect(callout.textContent).toContain('Rules also cover trace spans.');
    expect(callout.textContent).toContain('rejected');
    expect(callout.textContent).toContain('never stored unmasked');
  });

  it('delete uses ConfirmDialog and calls deleteRule on confirm', async () => {
    render(Page);
    await screen.findByRole('button', { name: 'Actions for Custom ID' });
    await chooseRowAction('Custom ID', 'Delete');
    expect(h.deleteRule).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('Delete rule');
    const confirmBtn = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Delete rule'
    ) as HTMLButtonElement;
    await fireEvent.click(confirmBtn);
    await waitFor(() => expect(h.deleteRule).toHaveBeenCalledWith('org-1', 'r1'));
  });

  it('a rule has one menu with its actions in words', async () => {
    render(Page);
    await screen.findByText('Custom ID');
    expect(await openRowMenu('Custom ID')).toEqual(['Edit', 'Delete']);
  });

  it('titles the edit dialog in sentence case', async () => {
    render(Page);
    await screen.findByText('Custom ID');
    await chooseRowAction('Custom ID', 'Edit');
    expect(await screen.findByText('Edit rule')).toBeInTheDocument();
    expect(screen.queryByText('Edit Rule')).toBeNull();
  });

  it('sends the current organization with every call and follows an organization switch', async () => {
    render(Page);
    await screen.findByText('Custom ID');
    expect(h.getProjects).toHaveBeenLastCalledWith('org-1');
    await fireEvent.click(screen.getByRole('switch', { name: 'Enable Custom ID' }));
    await waitFor(() => expect(h.updateRule).toHaveBeenCalledWith('org-1', 'r1', { enabled: false }));
    await fireEvent.click(screen.getByRole('button', { name: 'Test masking' }));
    await waitFor(() => expect(h.testMasking).toHaveBeenCalledTimes(1));
    expect(h.testMasking.mock.calls[0][0]).toBe('org-1');

    organizationStore.setCurrentOrganization({ ...org('owner'), id: 'org-2' } as never);
    await waitFor(() => expect(h.listRules).toHaveBeenLastCalledWith('org-2', undefined));
    expect(h.getProjects).toHaveBeenLastCalledWith('org-2');
  });

  describe('with a project selected', () => {
    async function selectProject() {
      h.listRules.mockImplementation(async (_org: string, projectId?: string) =>
        projectId
          ? [
              rule({ id: 'r1', name: 'email', displayName: 'Email', enabled: true }),
              rule({ id: 'r9', name: 'other', displayName: 'Other rule', projectId: 'p1' }),
            ]
          : [rule({ id: 'r1', name: 'email', displayName: 'Email', enabled: true })]
      );
      render(Page);
      await screen.findByText('Email');
      await chooseSelectOption(screen.getByLabelText('Applies to:'), 'Checkout');
      await waitFor(() => expect(h.listRules).toHaveBeenLastCalledWith('org-1', 'p1'));
      await screen.findByText('Other rule');
    }

    it('toggling an inherited organization rule creates a project row instead of updating it', async () => {
      await selectProject();
      await fireEvent.click(screen.getByRole('switch', { name: 'Enable Email' }));
      await waitFor(() => expect(h.createRule).toHaveBeenCalledTimes(1));
      expect(h.updateRule).not.toHaveBeenCalled();
      const [orgId, input] = h.createRule.mock.calls[0];
      expect(orgId).toBe('org-1');
      expect(input).toMatchObject({ name: 'email', projectId: 'p1', enabled: false });
    });

    it('tests masking with the project', async () => {
      await selectProject();
      expect(screen.getByRole('button', { name: 'Actions for Email' })).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: 'Test masking' }));
      await waitFor(() => expect(h.testMasking).toHaveBeenCalledTimes(1));
      expect(h.testMasking.mock.calls[0][3]).toBe('p1');
      expect(await openRowMenu('Other rule')).toEqual(['Edit', 'Delete']);
    });

    it('an inherited row cannot be deleted', async () => {
      await selectProject();
      expect(await openRowMenu('Email')).toEqual(['Edit']);
    });

    it('shows only the project row when it shadows an organization row of the same name', async () => {
      h.listRules.mockImplementation(async (_org: string, projectId?: string) =>
        projectId
          ? [
              rule({ id: 'r1', name: 'email', displayName: 'Email org', enabled: true }),
              rule({ id: 'r2', name: 'email', displayName: 'Email project', enabled: false, projectId: 'p1' }),
            ]
          : [rule({ id: 'r1', name: 'email', displayName: 'Email org' })]
      );
      render(Page);
      await screen.findByText('Email org');
      await chooseSelectOption(screen.getByLabelText('Applies to:'), 'Checkout');
      await screen.findByText('Email project');
      expect(screen.queryByText('Email org')).toBeNull();
    });
  });

  const fieldRule = (over: Record<string, unknown> = {}) =>
    rule({ id: 'f1', displayName: 'My tokens', patternType: 'field_name', regexPattern: null, fieldNames: ['my_token'], isBuiltIn: true, ...over });

  it('edits a field name rule, and says stored logs do not change', async () => {
    h.listRules.mockResolvedValue([fieldRule()]);
    render(Page);
    await screen.findByRole('button', { name: 'Actions for My tokens' });
    await chooseRowAction('My tokens', 'Edit');
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Logs already stored do not change');
    await fireEvent.input(screen.getByLabelText('Field names'), { target: { value: 'my_token, other' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(h.updateRule).toHaveBeenCalledTimes(1));
    expect(h.updateRule.mock.calls[0].slice(0, 2)).toEqual(['org-1', 'f1']);
    expect(h.updateRule.mock.calls[0][2].fieldNames).toEqual(['my_token', 'other']);
  });

  it('does not save a field name rule with no field names', async () => {
    h.listRules.mockResolvedValue([fieldRule()]);
    render(Page);
    await screen.findByRole('button', { name: 'Actions for My tokens' });
    await chooseRowAction('My tokens', 'Edit');
    await fireEvent.input(await screen.findByLabelText('Field names'), { target: { value: ' ' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(h.updateRule).not.toHaveBeenCalled();
    expect(h.toast.error).toHaveBeenCalledWith('Enter at least one field name');
  });

  it('deletes a field name rule, and says stored logs do not change', async () => {
    h.listRules.mockResolvedValue([fieldRule()]);
    render(Page);
    await screen.findByRole('button', { name: 'Actions for My tokens' });
    await chooseRowAction('My tokens', 'Delete');
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('Logs already stored do not change');
    const confirm = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Delete rule')!;
    await fireEvent.click(confirm);
    await waitFor(() => expect(h.deleteRule).toHaveBeenCalledWith('org-1', 'f1'));
  });

  it('offers no delete on a built-in field rule that has no settings of its own', async () => {
    h.listRules.mockResolvedValue([fieldRule({ id: 'builtin:secrets' })]);
    render(Page);
    await screen.findByRole('button', { name: 'Actions for My tokens' });
    expect(await openRowMenu('My tokens')).toEqual(['Edit']);
  });

  it('keeps the list of the last project chosen when an older answer arrives later', async () => {
    render(Page);
    await screen.findByText('Custom ID');
    let answerFirst: (rules: unknown[]) => void = () => {};
    h.listRules.mockImplementationOnce(() => new Promise((resolve) => (answerFirst = resolve)));
    h.listRules.mockResolvedValueOnce([rule({ id: 'b', displayName: 'Billing rule', projectId: 'p2' })]);
    await chooseSelectOption(screen.getByLabelText('Applies to:'), 'Checkout');
    await chooseSelectOption(screen.getByLabelText('Applies to:'), 'Billing');
    await screen.findByText('Billing rule');
    answerFirst([rule({ id: 'a', displayName: 'Checkout rule', projectId: 'p1' })]);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('Checkout rule')).toBeNull();
    expect(screen.getByText('Billing rule')).toBeInTheDocument();
  });

  const names = (over: Record<string, unknown> = {}) =>
    rule({ id: 'f1', name: 'tokens', displayName: 'My tokens', patternType: 'field_name', regexPattern: null, fieldNames: ['a_token', 'b_token'], ...over });

  it('warns when names are removed from a rule', async () => {
    h.listRules.mockResolvedValue([names()]);
    render(Page);
    await screen.findByRole('button', { name: 'Actions for My tokens' });
    await chooseRowAction('My tokens', 'Edit');
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).not.toContain('will be stored unmasked');
    await fireEvent.input(screen.getByLabelText('Field names'), { target: { value: 'a_token' } });
    expect(dialog.textContent).toContain('b_token will be stored unmasked');
  });

  it('warns when a rule is switched off', async () => {
    h.listRules.mockResolvedValue([names()]);
    render(Page);
    await fireEvent.click(await screen.findByRole('switch', { name: 'Enable My tokens' }));
    await waitFor(() => expect(h.toast.warning).toHaveBeenCalledWith(expect.stringContaining('no longer masked')));
  });

  it('says how soon a change applies', async () => {
    render(Page);
    await screen.findByText('Custom ID');
    expect(screen.getByTestId('pii-callouts').textContent).toContain('within 5 minutes');
  });

  it('shows a failed load as an error, never as no rules', async () => {
    h.listRules.mockRejectedValue(new Error('down'));
    render(Page);
    expect((await screen.findAllByRole('alert'))[0].textContent).toContain('Could not load');
    expect(screen.queryByText('No field name rules configured.')).toBeNull();
    h.listRules.mockResolvedValue([rule()]);
    await fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0]);
    expect(await screen.findByText('Custom ID')).toBeInTheDocument();
  });

  describe('a project override of an organization rule', () => {
    const org = () => names({ id: 'o1', enabled: true });
    const override = (over: Record<string, unknown> = {}) => names({ id: 'p1r', projectId: 'p1', ...over });

    async function openProject(rules: unknown[]) {
      // Under All projects the API returns the organization rows only.
      h.listRules.mockImplementation(async (_org: string, project?: string) => (project ? rules : [org()]));
      render(Page);
      await screen.findByText('My tokens');
      await chooseSelectOption(screen.getByLabelText('Applies to:'), 'Checkout');
      await waitFor(() => expect(h.listRules).toHaveBeenLastCalledWith('org-1', 'p1'));
      await screen.findByRole('button', { name: 'Actions for My tokens' });
    }

    it('says that switching it off leaves the organization rule masking', async () => {
      await openProject([org(), override({ enabled: false })]);
      expect(await screen.findByText(/still masked by the organization rule/i)).toBeInTheDocument();
      await chooseRowAction('My tokens', 'Edit');
      expect((await screen.findByRole('dialog')).textContent).toContain('the organization rule still masks this project');
    });

    it('says what deleting it does', async () => {
      await openProject([org(), override()]);
      await screen.findByRole('button', { name: 'Actions for My tokens' });
    await chooseRowAction('My tokens', 'Delete');
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog.textContent).toContain('goes back to the organization rule');
      expect(dialog.textContent).not.toContain('no longer be masked');
    });
  });

  it('sends only what was changed, with the rule as it was opened', async () => {
    h.listRules.mockResolvedValue([names()]);
    render(Page);
    await screen.findByRole('button', { name: 'Actions for My tokens' });
    await chooseRowAction('My tokens', 'Edit');
    await fireEvent.input(await screen.findByLabelText('Display name *'), { target: { value: 'Tokens' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(h.updateRule).toHaveBeenCalledTimes(1));
    expect(h.updateRule.mock.calls[0][2]).toEqual({
      displayName: 'Tokens',
      expected: {
        displayName: 'My tokens',
        description: null,
        regexPattern: null,
        fieldNames: ['a_token', 'b_token'],
        action: 'redact',
        enabled: true,
        priority: 50,
      },
    });
  });

  it('writes nothing when nothing was changed', async () => {
    h.listRules.mockResolvedValue([names()]);
    render(Page);
    await screen.findByRole('button', { name: 'Actions for My tokens' });
    await chooseRowAction('My tokens', 'Edit');
    await fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(h.updateRule).not.toHaveBeenCalled();
  });

  it('keeps a refused write on screen and reloads the rules', async () => {
    h.listRules.mockResolvedValue([names()]);
    h.updateRule.mockRejectedValue(new Error('This rule was changed since you opened it. Now: action hash.'));
    render(Page);
    await screen.findByRole('button', { name: 'Actions for My tokens' });
    await chooseRowAction('My tokens', 'Edit');
    await fireEvent.input(await screen.findByLabelText('Display name *'), { target: { value: 'Tokens' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog.textContent).toContain('Now: action hash'));
    expect(h.listRules).toHaveBeenCalledTimes(2);
  });

  it('does not copy an organization rule into a project once it has changed', async () => {
    h.listRules.mockImplementation(async () => [names({ id: 'o1' })]);
    render(Page);
    await screen.findByText('My tokens');
    await chooseSelectOption(screen.getByLabelText('Applies to:'), 'Checkout');
    await waitFor(() => expect(h.listRules).toHaveBeenLastCalledWith('org-1', 'p1'));
    await screen.findByRole('button', { name: 'Actions for My tokens' });
    await chooseRowAction('My tokens', 'Edit');
    h.listRules.mockImplementation(async () => [names({ id: 'o1', fieldNames: ['a_token', 'b_token', 'new_token'] })]);
    await fireEvent.input(await screen.findByLabelText('Display name *'), { target: { value: 'Tokens' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('new_token'));
    expect(h.createRule).not.toHaveBeenCalled();
  });
});
