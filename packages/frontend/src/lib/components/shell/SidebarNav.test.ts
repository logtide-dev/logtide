import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';
import SidebarNav from './SidebarNav.svelte';
import { flatNavItems } from '$lib/nav/nav-items';

function renderNav(props: { pathname?: string; isAdmin?: boolean; onNavigate?: () => void } = {}) {
  return render(SidebarNav, {
    props: { pathname: '/dashboard', isAdmin: false, ...props },
  });
}

describe('SidebarNav', () => {
  it('renders every nav item once with its data-nav-item (groups open inside their area)', () => {
    const { container } = renderNav({ pathname: '/dashboard/metrics' });
    const rendered = Array.from(container.querySelectorAll('[data-nav-item]')).map((a) =>
      a.getAttribute('data-nav-item')
    );
    // the group row comes right before its children
    const expected = flatNavItems().flatMap((i) => {
      if (i.id === 'metrics-sources') return ['metrics', i.id];
      // Traces is closed outside its area: only its row shows.
      if (i.id === 'traces-list') return ['traces'];
      if (i.id === 'security-rules') return ['rules'];
      if (i.id === 'security-coverage') return ['reports'];
      if (i.id === 'security-log-sources') return ['setup'];
      const closed = ['security-detectors', 'security-exceptions', 'security-compliance', 'security-sources'];
      return i.id.startsWith('traces-') || closed.includes(i.id) ? [] : [i.id];
    });
    expect(rendered).toEqual(expected);
  });

  it('the views under Traces keep the filters and the range, and drop what belongs to one view', () => {
    const { container } = render(SidebarNav, {
      props: { pathname: '/dashboard/traces', search: '?project=p1&range=24h&service=api&page=3&peek=t1', isAdmin: false },
    });
    const link = (id: string) =>
      new URL(container.querySelector(`[data-nav-item="${id}"]`)!.getAttribute('href')!, 'http://x');
    expect(link('traces-analyze').pathname).toBe('/dashboard/traces/analyze');
    const analyze = link('traces-analyze').searchParams;
    expect(analyze.has('tab')).toBe(false);
    expect(analyze.get('service')).toBe('api');
    expect(analyze.get('range')).toBe('24h');
    expect(analyze.has('page')).toBe(false);
    expect(analyze.has('peek')).toBe(false);
    expect(link('traces-list').pathname).toBe('/dashboard/traces');
  });

  it('keeps the filters from one view to another', () => {
    const { container } = render(SidebarNav, {
      props: { pathname: '/dashboard/traces/service-map', search: '?project=p1&service=api', isAdmin: false },
    });
    const href = (id: string) => container.querySelector(`[data-nav-item="${id}"]`)!.getAttribute('href');
    expect(href('traces-list')).toBe('/dashboard/traces?project=p1&service=api');
    expect(href('traces-operations')).toBe('/dashboard/traces/operations?project=p1&service=api');
  });

  it('from the traces page, Conversations still opens its own page', () => {
    const { container } = render(SidebarNav, { props: { pathname: '/dashboard/traces', search: '?project=p1&range=24h', isAdmin: false } });
    expect(container.querySelector('[data-nav-item="traces-conversations"]')!.getAttribute('href')).toBe('/dashboard/traces/conversations');
  });

  it('outside the traces page the views are plain links', () => {
    const { container } = render(SidebarNav, { props: { pathname: '/dashboard/traces/abc', search: '?span=s1', isAdmin: false } });
    expect(container.querySelector('[data-nav-item="traces-map"]')!.getAttribute('href')).toBe('/dashboard/traces/service-map');
  });

  it('opens the Metrics group inside Metrics, closes it elsewhere, and the chevron overrides it', async () => {
    const view = renderNav({ pathname: '/dashboard/logs' });
    const children = () => view.container.querySelectorAll('[data-nav-item^="metrics-"]').length;
    expect(children()).toBe(0);
    const toggle = screen.getByRole('button', { name: 'Expand Metrics' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await fireEvent.click(toggle);
    expect(children()).toBe(3);
    expect(screen.getByRole('button', { name: 'Collapse Metrics' }).getAttribute('aria-expanded')).toBe('true');

    // Entering the area resets the manual choice: open.
    await view.rerender({ pathname: '/dashboard/metrics/catalog', isAdmin: false });
    expect(children()).toBe(3);
    expect(view.container.querySelector('[aria-current="page"]')?.getAttribute('data-nav-item')).toBe('metrics-catalog');
    // Closing by hand inside the area works until the area changes.
    await fireEvent.click(screen.getByRole('button', { name: 'Collapse Metrics' }));
    expect(children()).toBe(0);
    await view.rerender({ pathname: '/dashboard/metrics/explore', isAdmin: false });
    expect(children()).toBe(0);
    // Leaving the area closes it.
    await view.rerender({ pathname: '/dashboard/alerts', isAdmin: false });
    expect(children()).toBe(0);
    await view.rerender({ pathname: '/dashboard/metrics', isAdmin: false });
    expect(children()).toBe(3);
  });

  it('opens one security group at a time, by the page and not by its address', async () => {
    const view = renderNav({ pathname: '/dashboard/security/rules/r1' });
    const groups = () => ['Rules', 'Reports', 'Setup'].filter((name) => screen.queryByRole('button', { name: `Collapse ${name}` }));
    const current = () => view.container.querySelector('[aria-current="page"]')?.textContent?.trim();
    expect(groups()).toEqual(['Rules']);
    expect(current()).toBe('All rules');
    // Below the address of the rules, but a page of Setup.
    await view.rerender({ pathname: '/dashboard/security/rules/sync-results', isAdmin: false });
    expect(groups()).toEqual(['Setup']);
    expect(current()).toBe('Rule sources');
    await view.rerender({ pathname: '/dashboard/security/compliance', isAdmin: false });
    expect(groups()).toEqual(['Reports']);
    expect(current()).toBe('Compliance');
    await view.rerender({ pathname: '/dashboard/security', isAdmin: false });
    expect(groups()).toEqual([]);
    expect(current()).toBe('Overview');
  });

  it('brings the current entry into view by scrolling the menu, not the page', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const [top, bottom] =
        this.tagName === 'NAV' ? [64, 700]
        : this.getAttribute('data-nav-item') === 'security-log-sources' ? [740, 770]
        : this.getAttribute('data-nav-group') === 'setup' ? [700, 810]
        : [100, 130];
      return { top, bottom } as DOMRect;
    });
    const view = renderNav({ pathname: '/dashboard/logs' });
    const nav = view.container.querySelector('nav')!;
    await new Promise((r) => setTimeout(r));
    expect(nav.scrollTop).toBe(0);
    await view.rerender({ pathname: '/dashboard/security/log-sources', isAdmin: false });
    await waitFor(() => expect(nav.scrollTop).toBeGreaterThan(0));
    expect(scrollIntoView).not.toHaveBeenCalled();
    rect.mockRestore();
  });

  it('hides the admin entry unless the user is an admin', () => {
    const { container, unmount } = renderNav({ isAdmin: false });
    expect(container.querySelector('[data-nav-item="admin"]')).toBeNull();
    unmount();

    const admin = renderNav({ isAdmin: true });
    expect(admin.container.querySelector('[data-nav-item="admin"]')).not.toBeNull();
    expect(screen.getByText('Instance admin')).toBeInTheDocument();
  });

  it('marks the active link with aria-current page', () => {
    const { container } = renderNav({ pathname: '/dashboard/security/rules/x' });
    const current = Array.from(container.querySelectorAll('[aria-current="page"]')).map((a) =>
      a.getAttribute('data-nav-item')
    );
    expect(current).toEqual(['security-rules']);
  });

  it('opens external links in a new tab with noopener', () => {
    const { container } = renderNav();
    for (const id of ['docs', 'github']) {
      const link = container.querySelector(`[data-nav-item="${id}"]`)!;
      expect(link).toHaveAttribute('target', '_blank');
      expect(link.getAttribute('rel')).toContain('noopener');
    }
  });

  it('calls onNavigate when a link is clicked', async () => {
    const onNavigate = vi.fn();
    const { container } = renderNav({ onNavigate });
    await fireEvent.click(container.querySelector('[data-nav-item="logs"]')!);
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it('shows the instance admin entry with its own icon, not the security shield', () => {
    const { container } = renderNav({ isAdmin: true });
    const admin = container.querySelector('[data-nav-item="admin"]')!;
    const overview = container.querySelector('[data-nav-item="security-overview"]')!;
    expect(admin.querySelector('[data-icon]')!.getAttribute('data-icon')).toBe('admin');
    expect(overview.querySelector('[data-icon]')!.getAttribute('data-icon')).toBe('security-overview');
    // Different svg paths prove the icons differ
    expect(admin.querySelector('svg')!.innerHTML).not.toBe(overview.querySelector('svg')!.innerHTML);
  });

  it('uses sentence case section labels', () => {
    renderNav();
    for (const label of ['Explore', 'Monitor', 'Security', 'Manage', 'Help']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
  });
});
