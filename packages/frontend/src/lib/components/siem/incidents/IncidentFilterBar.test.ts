import { describe, it, expect, vi, type Mock } from 'vitest';
import type { ComponentProps } from 'svelte';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';
import IncidentFilterBar from './IncidentFilterBar.svelte';

vi.mock('$lib/api/detections', async (original) => ({
  ...(await original<typeof import('$lib/api/detections')>()),
  detectionsAPI: { source: vi.fn().mockResolvedValue({ kind: 'sigma', title: 'Failed logins' }) },
}));

type P = ComponentProps<typeof IncidentFilterBar>;
type Props = P & { onChange: Mock; onReset: Mock };

function props(over: Partial<P> = {}): Props {
  return {
    organizationId: 'org-1',
    status: ['open', 'investigating'],
    severity: [],
    source: [],
    assignee: 'anyone',
    onChange: vi.fn(),
    onReset: vi.fn(),
    ...over,
  } as Props;
}

describe('IncidentFilterBar', () => {
  it('renders Acknowledged not Investigating', () => {
    render(IncidentFilterBar, { props: props() });
    expect(screen.getByText('Open, Acknowledged')).toBeTruthy();
    expect(screen.queryByText(/Investigating/)).toBeNull();
  });

  it('selecting a source calls onChange({source:[...]})', async () => {
    const p = props();
    render(IncidentFilterBar, { props: p });
    await fireEvent.click(screen.getByRole('button', { name: 'More filters' }));
    const box = await screen.findByRole('checkbox', { name: 'Alert' });
    await fireEvent.click(box);
    await waitFor(() => expect(p.onChange).toHaveBeenCalledWith({ source: ['alert'] }));
  });

  it('unchecking every status falls back to all', async () => {
    const p = props({ status: ['open'] });
    render(IncidentFilterBar, { props: p });
    await fireEvent.click(screen.getByRole('button', { name: /^Status/ }));
    await fireEvent.click(await screen.findByRole('checkbox', { name: 'Open' }));
    await waitFor(() => expect(p.onChange).toHaveBeenCalledWith({ status: 'all' }));
  });

  it('Me button emits assignee me', async () => {
    const p = props();
    render(IncidentFilterBar, { props: p });
    await fireEvent.click(screen.getByRole('button', { name: 'Me' }));
    expect(p.onChange).toHaveBeenCalledWith({ assignee: 'me' });
    expect(screen.getByRole('button', { name: 'Anyone' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('ruleId chip removable emits ruleId undefined', async () => {
    const p = props({ ruleId: 'rule-1' });
    render(IncidentFilterBar, { props: p });
    expect(await screen.findByText('Rule: Failed logins')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Remove filter Rule: Failed logins' }));
    expect(p.onChange).toHaveBeenCalledWith({ ruleId: undefined });
  });

  it('keeps the rare filters behind one button, and shows what is active as chips', async () => {
    const { unmount } = render(IncidentFilterBar, { props: props() });
    expect(screen.queryByRole('group', { name: 'Active filters' })).toBeNull();
    expect(screen.queryByLabelText('Created from')).toBeNull();
    unmount();
    const p = props({ severity: ['high'], tlp: ['none'], from: '2026-12-01', assignee: 'me', status: 'all' });
    render(IncidentFilterBar, { props: p });
    expect(screen.getByRole('button', { name: 'More filters, 2 active' })).toBeTruthy();
    for (const name of ['Severity: High', 'TLP: Not set', 'From: 2026-12-01', 'Assignee: Me', 'Status: All']) {
      expect(screen.getByRole('button', { name: `Remove filter ${name}` })).toBeTruthy();
    }
    await fireEvent.click(screen.getByRole('button', { name: 'Remove filter Status: All' }));
    expect(p.onChange).toHaveBeenCalledWith({ status: ['open', 'investigating'] });
    await fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(p.onReset).toHaveBeenCalledTimes(1);
  });
});
