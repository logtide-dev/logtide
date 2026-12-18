import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import SaveSearchDialog from './SaveSearchDialog.svelte';

const base = { open: true, onSubmit: vi.fn() };

describe('SaveSearchDialog wording', () => {
  it('defaults to the saved search texts', async () => {
    render(SaveSearchDialog, { props: { ...base, mode: 'create' } });
    expect(await screen.findByRole('heading', { name: 'Save search' })).toBeInTheDocument();
    expect(screen.getByText('Saves the current query, projects, time range, view and columns.')).toBeInTheDocument();
  });

  it('defaults the rename title', async () => {
    render(SaveSearchDialog, { props: { ...base, mode: 'rename' } });
    expect(await screen.findByRole('heading', { name: 'Rename saved search' })).toBeInTheDocument();
  });

  it('takes the wording from props', async () => {
    render(SaveSearchDialog, {
      props: { ...base, mode: 'create', createTitle: 'Save view', createDescription: 'Saves the filters.' },
    });
    expect(await screen.findByRole('heading', { name: 'Save view' })).toBeInTheDocument();
    expect(screen.getByText('Saves the filters.')).toBeInTheDocument();
  });
});
