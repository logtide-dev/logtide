import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ getProjects: vi.fn(), preview: vi.fn(), previewRows: vi.fn() }));

vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: h.getProjects } }));
vi.mock('$lib/api/log-pipeline', () => ({
  logPipelineAPI: { preview: h.preview, previewRows: h.previewRows },
}));

import PipelinePreview from './PipelinePreview.svelte';
import { chooseSelectOption } from '$lib/test-utils/select-field';

const steps = [
  { type: 'parser', parser: 'nginx' },
  { type: 'geoip', field: 'client_ip', target: 'geo' },
  { type: 'grok', pattern: 'x' },
] as never;

const result = {
  rows: [
    { id: '1', time: '2026-12-01T10:00:00.000Z', message: 'GET /health', added: { http_status: 200 }, changed: {}, errors: [] },
    {
      id: '2',
      time: '2026-12-01T10:00:01.000Z',
      message: 'POST /login',
      added: { geo_country: 'United Kingdom' },
      changed: { client_ip: { before: '-', after: '81.2.69.160' } },
      errors: [{ stepIndex: 2, error: 'The pattern took too long' }],
    },
  ],
  steps: [
    { stepIndex: 0, type: 'parser', matchedRows: 2 },
    { stepIndex: 1, type: 'geoip', matchedRows: 0 },
    { stepIndex: 2, type: 'grok', matchedRows: 0, reason: 'timeout' },
  ],
};

const run = () => fireEvent.click(screen.getByRole('button', { name: 'Run' }));

describe('PipelinePreview on recent logs', () => {
  beforeEach(() => {
    Object.values(h).forEach((m) => m.mockReset());
    h.getProjects.mockResolvedValue({ projects: [{ id: 'p1', name: 'Checkout' }] });
    h.previewRows.mockResolvedValue(result);
  });

  it('runs on the last 20 logs of the project of the pipeline', async () => {
    render(PipelinePreview, { organizationId: 'org-1', steps, projectId: 'p9' });
    await run();
    expect(h.previewRows).toHaveBeenCalledWith('org-1', 'p9', steps, 20);
    expect(h.getProjects).not.toHaveBeenCalled();
  });

  it('asks which project for an organization-wide pipeline, and how many logs', async () => {
    render(PipelinePreview, { organizationId: 'org-1', steps });
    expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled();
    await vi.waitFor(() => expect(h.getProjects).toHaveBeenCalled());
    await chooseSelectOption(screen.getByRole('combobox', { name: 'Project' }), 'Checkout');
    await chooseSelectOption(screen.getByRole('combobox', { name: 'Number of logs' }), '50');
    await run();
    expect(h.previewRows).toHaveBeenCalledWith('org-1', 'p1', steps, 50);
  });

  it('shows rows per step, and why a step gave none', async () => {
    render(PipelinePreview, { organizationId: 'org-1', steps, projectId: 'p1' });
    await run();
    const summary = await screen.findByRole('list', { name: 'Rows per step' });
    const lines = within(summary).getAllByRole('listitem').map((li) => li.textContent!.replace(/\s+/g, ' ').trim());
    expect(lines[0]).toBe('Step 1 nginx parser 2 of 2 rows');
    expect(lines[1]).toBe('Step 2 geoip 0 of 2 rows never matches');
    expect(lines[2]).toBe('Step 3 grok 0 of 2 rows ran out of time');
    expect(screen.getByText(/already been through masking and the current pipeline/)).toBeInTheDocument();
  });

  it('opens a row to show added and changed fields', async () => {
    render(PipelinePreview, { organizationId: 'org-1', steps, projectId: 'p1' });
    await run();
    const row = await screen.findByRole('button', { name: /POST \/login/ });
    expect(row).toHaveAttribute('aria-expanded', 'false');
    expect(row.textContent).toContain('+1 field, 1 changed, 1 error');
    await fireEvent.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    const details = document.getElementById(row.getAttribute('aria-controls')!)!;
    const text = details.textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('Added geo_country "United Kingdom"');
    expect(text).toContain('Changed client_ip "-" → to "81.2.69.160"');
    expect(text).toContain('Step 3: The pattern took too long');
  });

  it('says when the project has no logs, without calling the steps unmatched', async () => {
    h.previewRows.mockResolvedValue({ rows: [], steps: [{ stepIndex: 0, type: 'parser', matchedRows: 0 }] });
    render(PipelinePreview, { organizationId: 'org-1', steps, projectId: 'p1' });
    await run();
    expect(await screen.findByText('No logs in this project in the last 30 days.')).toBeInTheDocument();
    expect(screen.queryByText('never matches')).toBeNull();
  });

  it('says that results are old after the steps change', async () => {
    const view = render(PipelinePreview, { organizationId: 'org-1', steps, projectId: 'p1' });
    await run();
    await screen.findByRole('list', { name: 'Rows per step' });
    expect(screen.queryByText(/Run again/)).toBeNull();
    await view.rerender({ organizationId: 'org-1', steps: [{ type: 'grok', pattern: 'y' }] as never, projectId: 'p1' });
    expect(screen.getByText(/Run again/)).toBeInTheDocument();
  });

  it('shows why a run failed', async () => {
    h.previewRows.mockRejectedValue(new Error('Step 3: pattern is required'));
    render(PipelinePreview, { organizationId: 'org-1', steps, projectId: 'p1' });
    await run();
    expect((await screen.findByRole('alert')).textContent).toContain('Step 3: pattern is required');
  });

  it('offers to try again when the projects cannot be loaded', async () => {
    h.getProjects.mockRejectedValueOnce(new Error('nope'));
    render(PipelinePreview, { organizationId: 'org-1', steps });
    await fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(h.getProjects).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull());
  });
});

describe('PipelinePreview on a pasted log', () => {
  beforeEach(() => {
    Object.values(h).forEach((m) => m.mockReset());
    h.preview.mockResolvedValue({
      steps: [{ step: { type: 'parser', parser: 'nginx' }, extracted: { http_status: 200 } }],
      merged: { http_status: 200 },
    });
  });

  it('shows what the steps give on the text', async () => {
    render(PipelinePreview, { organizationId: 'org-1', steps, projectId: 'p1' });
    await fireEvent.click(screen.getByRole('tab', { name: 'Paste a log' }));
    await fireEvent.input(screen.getByLabelText('Sample log message'), { target: { value: 'a line' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Run preview' }));
    expect(h.preview).toHaveBeenCalledWith('org-1', steps, 'a line');
    expect(await screen.findByText('1 field(s) extracted')).toBeInTheDocument();
  });
});
