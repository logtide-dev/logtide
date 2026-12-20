import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';
import CreateDashboardDialog from './CreateDashboardDialog.svelte';
import YamlImportDialog from './YamlImportDialog.svelte';

describe('CreateDashboardDialog', () => {
  it('shows the server error and stays open when creating fails', async () => {
    const onCreate = vi.fn().mockRejectedValue(new Error('Dashboard limit reached'));
    const onOpenChange = vi.fn();
    render(CreateDashboardDialog, { props: { open: true, onCreate, onOpenChange } });
    await fireEvent.input(await screen.findByLabelText('Name'), { target: { value: 'Ops' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Create dashboard' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Dashboard limit reached');
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(screen.getByLabelText('Name')).toHaveValue('Ops');
  });

  it('closes on success', async () => {
    const onCreate = vi.fn().mockResolvedValue(undefined);
    const onOpenChange = vi.fn();
    render(CreateDashboardDialog, { props: { open: true, onCreate, onOpenChange } });
    await fireEvent.input(await screen.findByLabelText('Name'), { target: { value: 'Ops' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Create dashboard' }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(onCreate).toHaveBeenCalledWith({ name: 'Ops', description: undefined, isPersonal: false });
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('YamlImportDialog', () => {
  it('shows the server error and keeps the YAML when importing fails', async () => {
    const onImport = vi.fn().mockRejectedValue(new Error('Invalid YAML'));
    const onOpenChange = vi.fn();
    render(YamlImportDialog, { props: { open: true, onImport, onOpenChange } });
    await fireEvent.input(await screen.findByLabelText('Or paste YAML'), { target: { value: 'a: [' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid YAML');
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(screen.getByLabelText('Or paste YAML')).toHaveValue('a: [');
  });

  it('closes on success', async () => {
    const onImport = vi.fn().mockResolvedValue(undefined);
    const onOpenChange = vi.fn();
    render(YamlImportDialog, { props: { open: true, onImport, onOpenChange } });
    await fireEvent.input(await screen.findByLabelText('Or paste YAML'), { target: { value: 'name: x' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });
});
