import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import DockResizer from './DockResizer.svelte';
import { clampDockWidth, readDockWidth, saveDockWidth } from './dock-width';

describe('dock width', () => {
  beforeEach(() => localStorage.clear());

  it('keeps the panel readable and leaves room for the trace', () => {
    expect(clampDockWidth(100, 1200)).toBe(320);
    expect(clampDockWidth(5000, 1200)).toBe(840);
    expect(clampDockWidth(600, 500)).toBe(320);
  });

  it('is remembered, and falls back on a bad value', () => {
    expect(readDockWidth()).toBe(380);
    saveDockWidth(612);
    expect(readDockWidth()).toBe(612);
    localStorage.setItem('logtide_trace_dock_width', 'wide');
    expect(readDockWidth()).toBe(380);
  });

  it('follows the arrows and a double click', async () => {
    const onResize = vi.fn();
    const onCommit = vi.fn();
    render(DockResizer, { width: 400, available: 1200, onResize, onCommit });
    const handle = screen.getByRole('separator', { name: 'Resize the span panel' });
    await fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(onResize).toHaveBeenLastCalledWith(424);
    await fireEvent.dblClick(handle);
    expect(onResize).toHaveBeenLastCalledWith(380);
    expect(onCommit).toHaveBeenCalledTimes(2);
  });
});
