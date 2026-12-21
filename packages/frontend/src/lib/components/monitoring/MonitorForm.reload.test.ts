import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const api = vi.hoisted(() => ({ getMonitorChannels: vi.fn(), setMonitorChannels: vi.fn() }));
vi.mock('$lib/stores/monitoring', () => ({ monitoringStore: {} }));
vi.mock('$lib/api/monitoring', () => api);
vi.mock('$lib/api/logs', () => ({ logsAPI: { getServices: vi.fn() } }));
vi.mock('$lib/stores/capabilities', () => ({ capabilitiesStore: { limitOf: () => null } }));
vi.mock('$lib/components/notification-channels/WillNotify.svelte', async () => ({
  default: (await import('../../../test-stubs/WillNotifyStub.svelte')).default,
}));
vi.mock('$lib/components/notification-channels/ChannelSelector.svelte', async () => ({
  default: (await import('../../../test-stubs/ChannelSelectorStub.svelte')).default,
}));

import MonitorForm from './MonitorForm.svelte';

const monitor = (over: Record<string, unknown> = {}) => ({
  id: 'm1',
  projectId: 'p1',
  name: 'API',
  type: 'http',
  target: 'https://example.com',
  intervalSeconds: 120,
  timeoutSeconds: 10,
  failureThreshold: 2,
  autoResolve: true,
  enabled: true,
  severity: 'medium',
  httpConfig: { method: 'GET' },
  ...over,
});

beforeEach(() => api.getMonitorChannels.mockReset().mockResolvedValue({ channels: [] }));

describe('monitor form and reloads', () => {
  it('keeps unsaved input when the monitor object is replaced, and refills for another monitor', async () => {
    const view = render(MonitorForm, {
      props: {
        open: true,
        mode: 'edit',
        monitor: monitor() as never,
        orgId: 'org-1',
        projectId: 'p1',
        projects: [{ id: 'p1', name: 'Main' }],
        onSaved: vi.fn(),
      },
    });
    const name = screen.getByLabelText('Name') as HTMLInputElement;
    await fireEvent.input(name, { target: { value: 'Typed' } });

    await view.rerender({ monitor: monitor({ updatedAt: 'later' }) as never });
    expect(name.value).toBe('Typed');
    expect(api.getMonitorChannels).toHaveBeenCalledTimes(1);

    await view.rerender({ monitor: monitor({ id: 'm2', name: 'Web' }) as never });
    await waitFor(() => expect(name.value).toBe('Web'));
  });
});
