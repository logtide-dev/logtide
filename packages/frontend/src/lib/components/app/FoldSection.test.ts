import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import FoldSection from './FoldSection.harness.svelte';

describe('FoldSection', () => {
  it('draws what is in it when it is opened, and keeps what was typed when it is closed', async () => {
    render(FoldSection);
    const button = screen.getByRole('button', { name: 'Text' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button).toHaveAccessibleDescription('Of the rule');
    expect(screen.queryByLabelText('Draft')).toBeNull();

    await fireEvent.click(button);
    await fireEvent.input(screen.getByRole('textbox', { name: 'Draft' }), { target: { value: 'half done' } });
    await fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('textbox', { name: 'Draft' })).toBeNull();
    await fireEvent.click(button);
    expect(screen.getByRole('textbox', { name: 'Draft' })).toHaveValue('half done');
  });

  it('can start open', () => {
    render(FoldSection, { open: true });
    expect(screen.getByRole('textbox', { name: 'Draft' })).toBeInTheDocument();
  });
});
