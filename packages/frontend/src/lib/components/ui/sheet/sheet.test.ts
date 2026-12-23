import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import SheetHarness from './sheet-harness.test.svelte';

describe('Sheet', () => {
  it('renders the content in a portal when open', () => {
    const { container } = render(SheetHarness, { open: true });
    const content = screen.getByTestId('sheet-content');
    expect(content).toBeTruthy();
    expect(container.contains(content)).toBe(false);
  });

  it('renders nothing when closed', () => {
    render(SheetHarness, { open: false });
    expect(screen.queryByTestId('sheet-content')).toBeNull();
  });

  it('pins a right sheet to the right edge at full height', () => {
    render(SheetHarness, { open: true });
    const cls = screen.getByTestId('sheet-content').className;
    expect(cls).toContain('right-0');
    expect(cls).toContain('inset-y-0');
  });

  it('supports the left and bottom sides', () => {
    const left = render(SheetHarness, { open: true, side: 'left' });
    expect(screen.getByTestId('sheet-content').className).toContain('left-0');
    left.unmount();
    render(SheetHarness, { open: true, side: 'bottom' });
    expect(screen.getByTestId('sheet-content').className).toContain('bottom-0');
  });

  it('modal=false leaves outside buttons clickable, shows no overlay and does not trap focus', async () => {
    const onOutside = vi.fn();
    const onOpenChange = vi.fn();
    render(SheetHarness, { open: true, modal: false, onOutside, onOpenChange });
    expect(document.querySelector('[data-sheet-overlay]')).toBeNull();
    const outside = screen.getByTestId('outside');
    await fireEvent.pointerDown(outside);
    await fireEvent.click(outside);
    expect(onOutside).toHaveBeenCalledTimes(1);
    outside.focus();
    expect(document.activeElement).toBe(outside);
    expect(screen.getByTestId('sheet-content')).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    await fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it('the default modal sheet has an overlay and traps focus', async () => {
    render(SheetHarness, { open: true });
    expect(document.querySelector('[data-sheet-overlay]')).not.toBeNull();
    const outside = screen.getByTestId('outside');
    outside.focus();
    await new Promise((r) => setTimeout(r, 20));
    expect(document.activeElement).not.toBe(outside);
    expect(screen.getByTestId('sheet-content').contains(document.activeElement)).toBe(true);
  });

  it('lies under the dialogs, whichever of the two was drawn first', () => {
    render(SheetHarness, { open: true });
    for (const part of [screen.getByTestId('sheet-content'), document.querySelector('[data-sheet-overlay]')!]) {
      expect(part.className).toContain('z-[45]');
      expect(part.className).not.toContain('z-50');
    }
  });
});
