import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const m = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock('$lib/api/projects', () => ({
  projectsAPI: { getTraceSampling: m.get, setTraceSampling: m.set },
}));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: m.toastSuccess, error: m.toastError, info: vi.fn(), warning: vi.fn() },
}));

import ProjectTraceSampling from './ProjectTraceSampling.svelte';

const sampled = { rate: 25, storedSpans7d: 250000, sampledOutSpans7d: 750000, sampledOutSpans24h: 12345 };

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.get.mockResolvedValue(sampled);
  m.set.mockImplementation(async (_id: string, rate: number) => ({ ...sampled, rate }));
});

const mount = (canManage = true) => render(ProjectTraceSampling, { projectId: 'p1', canManage });
const input = async () => (await screen.findByLabelText(/Keep this share of traces/)) as HTMLInputElement;
const save = () => screen.getByRole('button', { name: 'Save' });

describe('ProjectTraceSampling', () => {
  it('states what sampling does, in plain words', async () => {
    mount();
    await input();
    const text = document.body.textContent ?? '';
    expect(text).toMatch(/whole traces/i);
    expect(text).toMatch(/cannot be recovered/i);
    expect(text).toMatch(/errors are not kept/i);
    expect(text).toMatch(/OpenTelemetry Collector/);
    expect(text).toMatch(/estimated/i);
    expect(text).toContain('Percentiles come from stored spans. Counts on traces and dashboards read from hourly rollups are not scaled.');
  });

  it('shows the expected volume from what was received, and the sampled out count', async () => {
    mount();
    await input();
    expect(screen.getByTestId('sampling-expected')).toHaveTextContent(
      'At 25 percent about 35,714 spans a day are stored (1,000,000 received in 7 days)',
    );
    expect(screen.getByTestId('sampling-sampled-out')).toHaveTextContent(
      'Sampled out in the last 24 hours: 12,345 spans',
    );
  });

  it('leaves the volume out when usage metering is off, since nothing is counted then', async () => {
    m.get.mockResolvedValue({ ...sampled, storedSpans7d: 0, meteringEnabled: false });
    mount();
    await input();
    expect(screen.queryByTestId('sampling-expected')).toBeNull();
    expect(screen.getByTestId('sampling-sampled-out')).toBeInTheDocument();
  });

  it('recomputes the expected volume for a typed rate', async () => {
    mount();
    await fireEvent.input(await input(), { target: { value: '10' } });
    expect(screen.getByTestId('sampling-expected')).toHaveTextContent('At 10 percent about 14,286 spans a day');
  });

  it('says there is no data instead of inventing a number', async () => {
    m.get.mockResolvedValue({ rate: 100, storedSpans7d: 0, sampledOutSpans7d: 0, sampledOutSpans24h: 0 });
    mount();
    await input();
    expect(screen.getByTestId('sampling-expected')).toHaveTextContent('No spans were received in the last 7 days');
    expect(screen.getByTestId('sampling-expected').textContent).not.toMatch(/\d+ spans a day/);
  });


  it('never shows a non-zero expectation as zero', async () => {
    m.get.mockResolvedValue({ rate: 0.1, storedSpans7d: 3, sampledOutSpans7d: 0, sampledOutSpans24h: 0 });
    mount();
    await input();
    expect(screen.getByTestId('sampling-expected')).toHaveTextContent('fewer than 1 span a day');
  });

  it('TP03 sends nothing for an invalid value and shows the reason inline', async () => {
    mount();
    const field = await input();
    for (const bad of ['', '0.05', '100.1', '12,5', '1e1', '12.3456']) {
      await fireEvent.input(field, { target: { value: bad } });
      expect(save()).toBeDisabled();
      expect(screen.getByTestId('sampling-error')).toBeInTheDocument();
      await fireEvent.click(save());
    }
    expect(m.set).not.toHaveBeenCalled();
  });

  it('TP03 sends a valid rate as a number and shows a toast', async () => {
    mount();
    await fireEvent.input(await input(), { target: { value: '50' } });
    await fireEvent.click(save());
    await waitFor(() => expect(m.set).toHaveBeenCalledWith('p1', 50));
    expect(typeof m.set.mock.calls[0][1]).toBe('number');
    await waitFor(() => expect(m.toastSuccess).toHaveBeenCalled());
  });

  it('keeps Save disabled while the value is unchanged', async () => {
    mount();
    await input();
    expect(save()).toBeDisabled();
  });

  it('asks before lowering the rate and sends nothing until confirmed', async () => {
    mount();
    await fireEvent.input(await input(), { target: { value: '5' } });
    await fireEvent.click(save());
    expect(await screen.findByText(/Lower the sampling rate/)).toBeInTheDocument();
    expect(m.set).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(m.set).not.toHaveBeenCalled();
    await fireEvent.click(save());
    await fireEvent.click(await screen.findByRole('button', { name: 'Lower the rate' }));
    await waitFor(() => expect(m.set).toHaveBeenCalledWith('p1', 5));
  });

  it('does not ask when raising the rate', async () => {
    mount();
    await fireEvent.input(await input(), { target: { value: '80' } });
    await fireEvent.click(save());
    await waitFor(() => expect(m.set).toHaveBeenCalledWith('p1', 80));
    expect(screen.queryByText(/Lower the sampling rate/)).toBeNull();
  });

  it('keeps the typed value when the save fails', async () => {
    m.set.mockRejectedValue(new Error('Project is deleted'));
    mount();
    const field = await input();
    await fireEvent.input(field, { target: { value: '80' } });
    await fireEvent.click(save());
    await waitFor(() => expect(m.toastError).toHaveBeenCalled());
    expect(field.value).toBe('80');
    expect(screen.getByTestId('sampling-error')).toHaveTextContent('Project is deleted');
  });

  it('TP04 a member sees the value read-only', async () => {
    mount(false);
    const field = await input();
    expect(field).toBeDisabled();
    expect(field.value).toBe('25');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.getByTestId('read-only-notice')).toBeInTheDocument();
  });

  it('shows a load error with a retry', async () => {
    m.get.mockRejectedValueOnce(new Error('boom'));
    mount();
    expect(await screen.findByText('boom')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await input()).toBeInTheDocument();
  });

  it('TP06 stacks the field and the button on a narrow screen', async () => {
    mount();
    await input();
    const row = screen.getByTestId('sampling-form');
    expect(row.className).toContain('flex-col');
    expect(row.className).toContain('sm:flex-row');
    expect(screen.getByLabelText(/Keep this share of traces/).className).toContain('w-full');
  });
});
