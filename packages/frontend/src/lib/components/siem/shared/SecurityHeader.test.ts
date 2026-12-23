import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import SecurityHeader from './SecurityHeader.svelte';

describe('SecurityHeader', () => {
  it.each([
    ['rules', 'Rules'],
    ['detectors', 'Detectors'],
    ['exceptions', 'Exceptions'],
    ['log-sources', 'Log sources'],
    ['sources', 'Rule sources'],
    ['coverage', 'ATT&CK coverage'],
    ['compliance', 'Compliance'],
  ] as const)('the page of %s is called %s, with no bar to other pages', (section, title) => {
    render(SecurityHeader, { section, description: 'One line.' });
    expect(screen.getByRole('heading', { level: 1, name: title })).toBeInTheDocument();
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('a page inside an entry has its own title and a breadcrumb that leads back', () => {
    render(SecurityHeader, {
      section: 'sources',
      title: 'Sync results',
      breadcrumbs: [{ label: 'Rule sources', href: '/dashboard/security/rules/sources' }, { label: 'Sync results' }],
    });
    expect(screen.getByRole('heading', { level: 1, name: 'Sync results' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Rule sources' })).toHaveAttribute('href', '/dashboard/security/rules/sources');
  });

  it('has no empty menu where there is nothing to put in it', () => {
    render(SecurityHeader, { section: 'detections' });
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull();
  });

  it('keeps the menu alone at the right of the title at every width', () => {
    render(SecurityHeader, { section: 'coverage', description: 'A long line.', more: [{ label: 'Settings', href: '/x' }] });
    const actions = screen.getByRole('button', { name: 'More actions' }).parentElement!;
    expect(actions).not.toHaveClass('max-md:w-full');
    const row = screen.getByRole('heading', { level: 1 }).closest('header')!.lastElementChild!;
    expect(row).not.toHaveClass('flex-wrap');
  });

  it('puts the other actions in a menu, links as links', async () => {
    const onSelect = vi.fn();
    render(SecurityHeader, {
      section: 'coverage',
      more: [{ label: 'Export as CSV', onSelect }, { label: 'Settings', href: '/x' }, { label: 'Off', disabled: true }],
    });
    await fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: 'Settings' })).toHaveAttribute('href', '/x');
    expect(screen.getByRole('menuitem', { name: 'Off' })).toHaveAttribute('aria-disabled', 'true');
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Export as CSV' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});
