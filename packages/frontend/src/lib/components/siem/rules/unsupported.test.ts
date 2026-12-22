import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ validateYaml: vi.fn(), importRule: vi.fn(), updateRuleYaml: vi.fn(), success: vi.fn() }));

vi.mock('$lib/api/sigma', () => ({
  sigmaAPI: { validateYaml: h.validateYaml, importRule: h.importRule, updateRuleYaml: h.updateRuleYaml },
}));
vi.mock('$lib/api/sigma-testing', () => ({ sigmaTestingAPI: {} }));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: h.success, error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock('$lib/components/notification-channels', async () => ({
  ChannelSelector: (await import('./test-stub.svelte')).default,
}));
vi.mock('$lib/components/notification-channels/WillNotify.svelte', async () => ({
  default: (await import('./test-stub.svelte')).default,
}));

import ImportRuleDialog from './ImportRuleDialog.svelte';
import RuleYamlPanel from './RuleYamlPanel.svelte';
import RuleStateField from './RuleStateField.svelte';

// The answers of POST /api/v1/sigma/validate, as the server gives them.
const COUNT = {
  valid: true,
  errors: [],
  warnings: ['No service found in logsource. Alert will apply to all services.'],
  supported: false,
  problems: [
    {
      code: 'aggregation',
      message: 'Aggregations in the condition (such as "| count()") are not supported',
      path: 'detection.condition',
    },
  ],
  summary: { title: 'Many failed logins', level: 'high', status: 'stable', tags: [] },
};
const SEVERAL = {
  valid: false,
  errors: ['YAML parsing failed: expected a single document in the stream, but found more'],
  warnings: [],
};

async function type(text: string) {
  await fireEvent.input(screen.getByLabelText('Rule YAML'), { target: { value: text } });
  await vi.advanceTimersByTimeAsync(600);
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.values(h).forEach((m) => m.mockReset());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('a rule LogTide cannot run', () => {
  const dialog = { open: true, organizationId: 'org-1', onImported: vi.fn() };

  it('is said before the import, with what to use instead', async () => {
    h.validateYaml.mockResolvedValue(COUNT);
    h.importRule.mockResolvedValue({ sigmaRule: { id: 'r9' }, warnings: [], errors: [] });
    render(ImportRuleDialog, dialog);
    await type('title: x');
    expect(screen.getByText(/LogTide cannot run this rule/)).toBeInTheDocument();
    expect(screen.getByText(/Aggregations in the condition/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'create an alert with a threshold' })).toHaveAttribute('href', '/dashboard/alerts');
    expect(screen.queryByText(/Valid rule/)).toBeNull();
    expect(screen.getByText(/There is nothing to try/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run preview' })).toBeNull();

    await fireEvent.click(screen.getByRole('button', { name: 'Save as draft, it will not run' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.importRule).toHaveBeenCalledWith(expect.objectContaining({ state: 'draft' }));
    expect(h.success).toHaveBeenCalledWith('Rule saved as a draft. It does not run.');
  });

  it('a file with several rules says so in plain words', async () => {
    h.validateYaml.mockResolvedValue(SEVERAL);
    render(ImportRuleDialog, dialog);
    await type('title: a\n---\ntitle: b');
    expect(screen.getByText(/This file has several rules/)).toBeInTheDocument();
    expect(screen.queryByText(/expected a single document/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Import rule' })).toBeDisabled();
  });

  const panel = {
    yaml: 'title: Login',
    reconstructed: false,
    editable: true,
    organizationId: 'org-1',
    ruleId: 'r1',
    onSaved: vi.fn(),
  };

  it.each([
    ['production', /the rule is turned off/, 'Save and turn off'],
    ['draft', /cannot be moved to Test or Production/, 'Save, it will not run'],
  ] as const)('editing a rule in %s says what saving does', async (state, said, button) => {
    h.validateYaml.mockResolvedValue(COUNT);
    render(RuleYamlPanel, { ...panel, state });
    await fireEvent.click(screen.getByRole('button', { name: 'Edit YAML' }));
    await type('title: x');
    expect(screen.getByText(said)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: button })).toBeEnabled();
  });

  it('a rule running with its count ignored cannot take such a text', async () => {
    h.validateYaml.mockResolvedValue(COUNT);
    render(RuleYamlPanel, { ...panel, state: 'production', countIgnored: true });
    await fireEvent.click(screen.getByRole('button', { name: 'Edit YAML' }));
    await type('title: x');
    expect(screen.getByText(/This text cannot be saved/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('the state field says why Test and Production are missing', () => {
    render(RuleStateField, { rule: { title: 'Counts', state: 'off', supported: false }, onChange: vi.fn() });
    expect(screen.getByText('Cannot run: Draft or Off only')).toBeInTheDocument();
  });
});
