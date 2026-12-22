import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import TraceQueryBar from './TraceQueryBar.svelte';
import { removeAttrChip, validateAttr } from './attr';

function props(over: Record<string, unknown> = {}) {
  return {
    attr: '',
    chips: [],
    onAttr: vi.fn(),
    onClearChip: vi.fn(),
    onClearAll: vi.fn(),
    onJumpToTrace: vi.fn(),
    ...over,
  } as any;
}

const facetChip = { id: 'service:api', label: 'Service: api', clear: { services: [] } };

describe('TraceQueryBar', () => {
  it('uses the shared ids and placeholder', () => {
    render(TraceQueryBar, props());
    const input = document.getElementById('trace-query-input') as HTMLInputElement;
    expect(input.placeholder).toBe('attr filters, e.g. http.route:/api/checkout -retry:true');
    expect(document.getElementById('trace-id-input')).not.toBeNull();
  });

  it('an invalid attr shows the message with the position and does not commit', async () => {
    const p = props();
    render(TraceQueryBar, p);
    const input = screen.getByLabelText('Attribute filter');
    await fireEvent.input(input, { target: { value: 'free text' } });
    expect(screen.getByRole('alert').textContent).toMatch(/key:value.*\(character \d+\)/);
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(p.onAttr).not.toHaveBeenCalled();
  });

  it('Enter on a valid value commits once', async () => {
    const p = props();
    render(TraceQueryBar, p);
    const input = screen.getByLabelText('Attribute filter');
    await fireEvent.input(input, { target: { value: 'http.route:/api -retry:true' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(p.onAttr).toHaveBeenCalledTimes(1);
    expect(p.onAttr).toHaveBeenCalledWith('http.route:/api -retry:true');
  });

  it('removing an attr chip calls onAttr with removeAttrChip output', async () => {
    const attr = 'a:1 -b:2 c:3';
    const p = props({ attr });
    render(TraceQueryBar, p);
    const chip = validateAttr(attr).chips[1];
    await fireEvent.click(screen.getByRole('button', { name: 'Remove attribute filter -b:2' }));
    expect(p.onAttr).toHaveBeenCalledWith(removeAttrChip(attr, chip));
    expect(p.onAttr).toHaveBeenCalledWith('a:1 c:3');
  });

  it('facet chips call onClearChip', async () => {
    const p = props({ chips: [facetChip] });
    render(TraceQueryBar, p);
    expect(screen.getByText('Service: api')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Remove Service: api' }));
    expect(p.onClearChip).toHaveBeenCalledWith(facetChip);
  });

  it('Go jumps with the trimmed id and ignores an empty id', async () => {
    const p = props();
    render(TraceQueryBar, p);
    const go = screen.getByRole('button', { name: 'Go' });
    await fireEvent.click(go);
    expect(p.onJumpToTrace).not.toHaveBeenCalled();
    await fireEvent.input(screen.getByLabelText('Trace id'), { target: { value: '  abc123  ' } });
    await fireEvent.click(go);
    expect(p.onJumpToTrace).toHaveBeenCalledWith('abc123');
  });

  it('Clear all shows only with chips and calls onClearAll', async () => {
    const none = render(TraceQueryBar, props());
    expect(screen.queryByRole('button', { name: 'Clear all' })).toBeNull();
    none.unmount();
    const p = props({ chips: [facetChip] });
    render(TraceQueryBar, p);
    await fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(p.onClearAll).toHaveBeenCalledTimes(1);
  });

  it('Clear all also shows for attr chips alone', () => {
    render(TraceQueryBar, props({ attr: 'a:1' }));
    expect(screen.getByRole('button', { name: 'Clear all' })).toBeTruthy();
  });

  it('the input follows the committed attr prop', async () => {
    const view = render(TraceQueryBar, props({ attr: 'a:1' }));
    const input = screen.getByLabelText('Attribute filter') as HTMLInputElement;
    expect(input.value).toBe('a:1');
    await view.rerender({ attr: 'b:2' });
    expect(input.value).toBe('b:2');
  });
});

describe('TraceQueryBar composition', () => {
  it('ignores the Enter that confirms a composition', async () => {
    const p = props();
    render(TraceQueryBar, p);
    const input = screen.getByLabelText('Attribute filter');
    await fireEvent.input(input, { target: { value: 'a:1' } });
    await fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    const id = screen.getByLabelText('Trace id');
    await fireEvent.input(id, { target: { value: 'abc' } });
    await fireEvent.keyDown(id, { key: 'Enter', keyCode: 229 });
    expect(p.onAttr).not.toHaveBeenCalled();
    expect(p.onJumpToTrace).not.toHaveBeenCalled();
  });
});
