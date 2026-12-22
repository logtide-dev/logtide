import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/svelte';
import { page } from '$app/state';
import SecurityHeader from './SecurityHeader.svelte';

const at = (path: string) => ((page as { url: URL }).url = new URL(`http://localhost${path}`));

beforeEach(() => at('/dashboard/security/rules'));

describe('SecurityHeader', () => {
  it('has the title of the section and its tabs as links, the current one marked', () => {
    at('/dashboard/security/exceptions?rule=r1');
    render(SecurityHeader, { section: 'rules', description: 'One line.' });
    expect(screen.getByRole('heading', { level: 1, name: 'Rules' })).toBeInTheDocument();
    const tabs = within(screen.getByRole('navigation', { name: 'Rules pages' })).getAllByRole('link');
    expect(tabs.map((t) => [t.textContent?.trim(), t.getAttribute('href')])).toEqual([
      ['Rules', '/dashboard/security/rules'],
      ['Detectors', '/dashboard/security/detectors'],
      ['Exceptions', '/dashboard/security/exceptions'],
      ['Log sources', '/dashboard/security/log-sources'],
      ['Sources', '/dashboard/security/rules/sources'],
    ]);
    expect(tabs.filter((t) => t.getAttribute('aria-current') === 'page').map((t) => t.textContent?.trim())).toEqual(['Exceptions']);
  });

  it('keeps Sources current on the pages inside it, with the way back', () => {
    at('/dashboard/security/rules/sync-results');
    render(SecurityHeader, {
      section: 'rules',
      title: 'Sync results',
      breadcrumbs: [{ label: 'Sources', href: '/dashboard/security/rules/sources' }, { label: 'Sync results' }],
    });
    expect(screen.getByRole('heading', { level: 1, name: 'Sync results' })).toBeInTheDocument();
    const tabs = within(screen.getByRole('navigation', { name: 'Rules pages' }));
    expect(tabs.getByRole('link', { name: 'Sources' })).toHaveAttribute('aria-current', 'page');
  });

  it('has no tab bar and no empty menu where there is nothing to put in them', () => {
    render(SecurityHeader, { section: 'detections' });
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull();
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
