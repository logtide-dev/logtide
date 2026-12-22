import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';

vi.mock('$lib/api/receivers', async (original) => ({
	...(await original<typeof import('$lib/api/receivers')>()),
	receiversAPI: { listEvents: vi.fn().mockResolvedValue({ events: [] }), testMapping: vi.fn() },
}));

import EditReceiverDialog from './EditReceiverDialog.svelte';

const receiver = (extra: object) => ({ id: 'r1', name: 'Ops', fieldMapping: null, ...extra }) as never;
const onSubmit = vi.fn();
const onClose = vi.fn();
const open = (extra: object) => render(EditReceiverDialog, { projectId: 'p1', receiver: receiver(extra), onSubmit, onClose });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

beforeEach(() => {
	vi.clearAllMocks();
	onSubmit.mockResolvedValue(undefined);
});

describe('edit receiver', () => {
	it('saves the Wazuh level, with the one it opened with', async () => {
		open({ adapterType: 'wazuh', minLevel: 9 });
		const level = screen.getByLabelText('Lowest level that is a detection');
		expect(level).toHaveValue(9);
		await fireEvent.input(level, { target: { value: '12' } });
		await save();
		expect(onSubmit).toHaveBeenCalledWith({ minLevel: 12, expected: { name: 'Ops', fieldMapping: null, minLevel: 9 } });
	});

	it('says where the Wazuh script comes from', () => {
		open({ adapterType: 'wazuh', minLevel: 9 });
		expect(screen.getByRole('link', { name: /integrations\/wazuh/ }).getAttribute('href')).toBe(
			'https://github.com/logtide-dev/logtide/tree/main/integrations/wazuh'
		);
	});

	it('does not save a Wazuh level out of range', async () => {
		open({ adapterType: 'wazuh', minLevel: 9 });
		await fireEvent.input(screen.getByLabelText('Lowest level that is a detection'), { target: { value: '17' } });
		expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
	});

	it('changes what it creates and keeps the mapping it does not show', async () => {
		const incidentSettings = { output: 'both', notify: false, mapping: { title: 't', key: 'k', resolvedValues: ['fine'] } };
		open({ adapterType: 'generic', incidentSettings });
		await fireEvent.click(screen.getByRole('button', { name: 'Incidents' }));
		await save();
		expect(onSubmit).toHaveBeenCalledWith({
			incidentSettings: { ...incidentSettings, output: 'incidents' },
			expected: { name: 'Ops', fieldMapping: null, incidentSettings },
		});
	});

	it('saves name and incident settings together', async () => {
		open({ adapterType: 'grafana', incidentSettings: { output: 'incidents', notify: false } });
		await fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'Grafana prod' } });
		await fireEvent.click(screen.getByLabelText('Notify when an incident opens'));
		await save();
		expect(onSubmit).toHaveBeenCalledWith({
			name: 'Grafana prod',
			incidentSettings: { output: 'incidents', notify: true },
			expected: { name: 'Ops', fieldMapping: null, incidentSettings: { output: 'incidents', notify: false } },
		});
	});

	it('writes nothing when nothing changed, so a receiver without settings keeps producing logs', async () => {
		open({ adapterType: 'generic', incidentSettings: null });
		expect(screen.getByRole('button', { name: 'Logs' })).toHaveAttribute('aria-pressed', 'true');
		await save();
		await waitFor(() => expect(onClose).toHaveBeenCalled());
		expect(onSubmit).not.toHaveBeenCalled();
	});
});
