import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  listMappings: vi.fn(),
  suggestions: vi.fn(),
  previewImpact: vi.fn(),
  createMappings: vi.fn(),
  deleteMapping: vi.fn(),
  endQuiet: vi.fn(),
  listAliases: vi.fn(),
  setAlias: vi.fn(),
  deleteAlias: vi.fn(),
  successWithAction: vi.fn(),
}));

vi.mock('$lib/api/sigma-tuning', () => ({ sigmaTuningAPI: h }));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: vi.fn(), successWithAction: h.successWithAction, error: vi.fn(), info: vi.fn() },
}));

import ServiceMappings from './ServiceMappings.svelte';
import FieldNames from './FieldNames.svelte';

const mapping = {
  id: 'm1', projectId: null, servicePattern: 'edge*', product: null, category: 'webserver', service: null,
  quietUntil: new Date(Date.now() + 3_600_000 * 5).toISOString(), createdAt: '2026-12-01T00:00:00.000Z',
};
const props = { organizationId: 'org-1', projects: [], canManage: true };

beforeEach(() => {
  Object.values(h).forEach((m) => m.mockReset());
  h.listMappings.mockResolvedValue({ mappings: [mapping] });
  h.suggestions.mockResolvedValue({
    suggestions: [{ service: 'nginx-prod', kind: 'nginx', reason: 'service_name', targets: [{ category: 'webserver' }] }],
    complete: true,
  });
  h.previewImpact.mockResolvedValue({
    rulesWoken: 2, detections: 7, sampleLogs: 500, services: ['nginx-prod'], truncated: false,
    byRule: [{ ruleId: 'r1', title: 'Scanner', level: 'high', count: 7 }],
  });
  h.createMappings.mockResolvedValue({ mappings: [{ ...mapping, id: 'm2' }] });
  h.deleteMapping.mockResolvedValue(null);
  h.listAliases.mockResolvedValue({
    builtIn: [{ source: 'webserver', field: 'c-ip', aliases: ['client_ip'] }],
    aliases: [],
  });
  h.setAlias.mockResolvedValue({ alias: {} });
});

describe('log source suggestions', () => {
  it('says when rules were too expensive to try on every log', async () => {
    h.previewImpact.mockResolvedValue({
      rulesWoken: 1, detections: 0, sampleLogs: 500, services: ['nginx-prod'], truncated: false, byRule: [],
      notEvaluated: 20, evaluationError: 'Scanner: too many comparisons.',
    });
    render(ServiceMappings, props);
    await fireEvent.click(await screen.findByRole('button', { name: 'Review and confirm nginx-prod' }));
    const warning = await screen.findByRole('alert');
    expect(warning.textContent?.replace(/\s+/g, ' ')).toContain(
      'fully tried on 480 of 500 logs, so these numbers are not complete. Scanner: too many comparisons.',
    );
  });

  it('shows what confirming would do before anything is saved', async () => {
    render(ServiceMappings, props);
    await fireEvent.click(await screen.findByRole('button', { name: 'Review and confirm nginx-prod' }));
    expect(await screen.findByText(/2 active rules wake up/)).toBeInTheDocument();
    expect(screen.getByText('Scanner')).toBeInTheDocument();
    expect(h.createMappings).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(h.createMappings).toHaveBeenCalled());
    expect(h.createMappings.mock.calls[0][0]).toMatchObject({ servicePattern: 'nginx-prod', quietHours: 24 });

    await waitFor(() => expect(h.successWithAction).toHaveBeenCalled());
    h.successWithAction.mock.calls[0][1].onClick();
    await waitFor(() => expect(h.deleteMapping).toHaveBeenCalledWith('m2', 'org-1'));
  });

  it('says how many it removes and puts them back with their quiet time', async () => {
    render(ServiceMappings, props);
    await fireEvent.keyDown(await screen.findByRole('button', { name: 'Actions for edge*, Web server logs' }), { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: 'End the quiet period now' })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Remove 1 mapping?');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(h.successWithAction).toHaveBeenCalled());

    h.successWithAction.mock.calls[0][1].onClick();
    await waitFor(() => expect(h.createMappings).toHaveBeenCalled());
    expect(h.createMappings.mock.calls[0][0]).toMatchObject({ servicePattern: 'edge*', quietHours: 5 });
  });

  it('says when the services could not all be looked at in time', async () => {
    h.suggestions.mockResolvedValue({ suggestions: [], complete: false });
    render(ServiceMappings, props);
    expect(await screen.findByText(/Not every service could be looked at in time/)).toBeInTheDocument();
  });

  it('gives members the list without controls or suggestions', async () => {
    render(ServiceMappings, { ...props, canManage: false });
    expect((await screen.findAllByText('edge*')).length).toBeGreaterThan(0);
    expect(h.suggestions).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /Actions for|Add|Review/ })).toBeNull();
  });
});

describe('field names', () => {
  it('starts your own list from the built-in names', async () => {
    render(FieldNames, props);
    await fireEvent.click(await screen.findByRole('button', { name: 'Web server and proxy logs' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Change names of c-ip' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
    await waitFor(() => expect(h.setAlias).toHaveBeenCalled());
    expect(h.setAlias.mock.calls[0][0]).toMatchObject({ field: 'c-ip', aliases: ['client_ip'] });
  });
});
