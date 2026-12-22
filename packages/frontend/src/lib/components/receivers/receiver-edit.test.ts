import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import EditReceiverDialog from './EditReceiverDialog.svelte';

const receiver = (extra: object) => ({ id: 'r1', name: 'Ops', fieldMapping: null, ...extra }) as never;

describe('edit receiver', () => {
	it('saves the Wazuh level', async () => {
		const onSave = vi.fn().mockResolvedValue(undefined);
		render(EditReceiverDialog, { receiver: receiver({ adapterType: 'wazuh', minLevel: 9 }), onSave, onClose: vi.fn() });
		const level = screen.getByLabelText('Lowest level that is a detection');
		expect(level).toHaveValue(9);
		await fireEvent.input(level, { target: { value: '12' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		expect(onSave).toHaveBeenCalledWith('r1', { minLevel: 12 });
	});

	it('keeps the mapping it does not show', async () => {
		const onSave = vi.fn().mockResolvedValue(undefined);
		const incidentSettings = { output: 'both', mapping: { title: 't', key: 'k', resolvedValues: ['fine'] } };
		render(EditReceiverDialog, { receiver: receiver({ adapterType: 'generic', incidentSettings }), onSave, onClose: vi.fn() });
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		expect(onSave).toHaveBeenCalledWith('r1', {
			incidentSettings: { output: 'both', notify: false, mapping: { title: 't', key: 'k', resolvedValues: ['fine'] } },
		});
	});

	it('leaves a saved receiver without settings producing logs', async () => {
		const onSave = vi.fn().mockResolvedValue(undefined);
		render(EditReceiverDialog, { receiver: receiver({ adapterType: 'generic', incidentSettings: null }), onSave, onClose: vi.fn() });
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		expect(onSave).toHaveBeenCalledWith('r1', { incidentSettings: { output: 'logs' } });
	});
});
