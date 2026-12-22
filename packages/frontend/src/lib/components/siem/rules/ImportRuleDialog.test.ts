import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/svelte';

const validateYaml = vi.hoisted(() => vi.fn());
const importRule = vi.hoisted(() => vi.fn());

const previewUnsaved = vi.hoisted(() => vi.fn());
const trySamples = vi.hoisted(() => vi.fn());

vi.mock('$lib/api/sigma', () => ({ sigmaAPI: { validateYaml, importRule } }));
vi.mock('$lib/api/sigma-testing', () => ({ sigmaTestingAPI: { previewUnsaved, trySamples } }));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock('$lib/components/notification-channels', async () => {
  const stub = (await import('./test-stub.svelte')).default;
  return { ChannelSelector: stub };
});
vi.mock('$lib/components/notification-channels/WillNotify.svelte', async () => ({
  default: (await import('./test-stub.svelte')).default,
}));

import ImportRuleDialog from './ImportRuleDialog.svelte';

async function typeYaml(text: string) {
  const area = screen.getByLabelText('Rule YAML');
  await fireEvent.input(area, { target: { value: text } });
}

beforeEach(() => {
  vi.useFakeTimers();
  validateYaml.mockReset();
  importRule.mockReset();
  previewUnsaved.mockReset();
  trySamples.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('ImportRuleDialog', () => {
  it('shows validation errors from validateYaml', async () => {
    validateYaml.mockResolvedValue({ valid: false, errors: ['Missing detection'], warnings: [] });
    render(ImportRuleDialog, { open: true, organizationId: 'org-1', onImported: vi.fn() });
    await typeYaml('title: x');
    await vi.advanceTimersByTimeAsync(600);
    expect(validateYaml).toHaveBeenCalledWith('org-1', 'title: x');
    expect(screen.getByText('Missing detection')).toBeInTheDocument();
  });

  it('tries the text about to be imported, on history and on a pasted log', async () => {
    validateYaml.mockResolvedValue({ valid: true, errors: [], warnings: [] });
    previewUnsaved.mockResolvedValue({
      range: '24h', from: '2026-12-21T00:00:00.000Z', to: '2026-12-22T00:00:00.000Z', scanned: 40, matches: 0,
      suppressed: 0, notEvaluated: 0, evaluationError: null, truncated: false, truncatedReason: null,
      scannedFrom: '2026-12-21T00:00:00.000Z', samples: [],
    });
    trySamples.mockResolvedValue({
      results: [{ matched: true, error: null, matchedFields: { message: 'a needle' }, excepted: false }],
    });
    render(ImportRuleDialog, { open: true, organizationId: 'org-1', onImported: vi.fn() });
    expect(screen.queryByRole('button', { name: 'Run preview' })).toBeNull();
    await typeYaml('title: x');
    await vi.advanceTimersByTimeAsync(600);

    await fireEvent.click(screen.getByRole('button', { name: 'Run preview' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(previewUnsaved).toHaveBeenCalledWith('org-1', { yaml: 'title: x', range: '24h' });
    expect(screen.getByText('0 matches in 40 logs scanned')).toBeInTheDocument();

    await fireEvent.input(screen.getByLabelText('Or try it on one log, as text or JSON'), {
      target: { value: 'a needle' },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Try on this log' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(trySamples).toHaveBeenCalledWith('org-1', 'title: x', [{ log: 'a needle' }]);
    expect(screen.getByText('The rule matches this log.')).toBeInTheDocument();
    expect(importRule).not.toHaveBeenCalled();

    // Changed text, old results gone.
    await typeYaml('title: y');
    await vi.advanceTimersByTimeAsync(600);
    expect(screen.queryByText('0 matches in 40 logs scanned')).toBeNull();
    expect(screen.queryByText('The rule matches this log.')).toBeNull();
  });

  it('submit disabled while invalid', async () => {
    validateYaml.mockResolvedValue({ valid: false, errors: ['bad'], warnings: [] });
    render(ImportRuleDialog, { open: true, organizationId: 'org-1', onImported: vi.fn() });
    expect(screen.getByRole('button', { name: 'Import rule' })).toBeDisabled();
    await typeYaml('title: x');
    await vi.advanceTimersByTimeAsync(600);
    expect(screen.getByRole('button', { name: 'Import rule' })).toBeDisabled();
  });

  it('successful import calls onImported with the id', async () => {
    validateYaml.mockResolvedValue({
      valid: true,
      errors: [],
      warnings: [],
      summary: { title: 'Login', level: 'high', tags: [] },
    });
    importRule.mockResolvedValue({ sigmaRule: { id: 'rule-9' }, warnings: [], errors: [] });
    const onImported = vi.fn();
    render(ImportRuleDialog, { open: true, organizationId: 'org-1', onImported });
    await typeYaml('title: Login');
    await vi.advanceTimersByTimeAsync(600);
    expect(screen.getByText(/Valid rule: Login/)).toBeInTheDocument();
    const btn = screen.getByRole('button', { name: 'Import rule' });
    expect(btn).toBeEnabled();
    await fireEvent.click(btn);
    await vi.advanceTimersByTimeAsync(0);
    expect(importRule).toHaveBeenCalledWith({
      yaml: 'title: Login',
      organizationId: 'org-1',
      channelIds: undefined,
      state: 'draft',
    });
    expect(onImported).toHaveBeenCalledWith('rule-9');
  });

  it('file upload fills the textarea', async () => {
    validateYaml.mockResolvedValue({ valid: true, errors: [], warnings: [] });
    render(ImportRuleDialog, { open: true, organizationId: 'org-1', onImported: vi.fn() });
    const file = new File(['title: From file'], 'rule.yml', { type: 'text/yaml' });
    const input = screen.getByTestId('rule-file-input');
    await fireEvent.change(input, { target: { files: [file] } });
    await vi.advanceTimersByTimeAsync(0);
    expect((screen.getByLabelText('Rule YAML') as HTMLTextAreaElement).value).toBe('title: From file');
  });
});
