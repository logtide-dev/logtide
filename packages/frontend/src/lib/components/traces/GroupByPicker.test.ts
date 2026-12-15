import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import GroupByPicker from './GroupByPicker.svelte';
import type { SpanAttributeKey } from '$lib/api/traces';

const KEYS: SpanAttributeKey[] = [
  { key: 'http.route', source: 'span', count: 1240 },
  { key: 'deployment.environment', source: 'resource', count: 98 },
  { key: 'db.system', source: 'span', count: 7 },
];

function setup(
  props: {
    value?: string[];
    loadKeys?: () => Promise<SpanAttributeKey[]>;
  } = {}
) {
  const onChange = vi.fn();
  const loadKeys = props.loadKeys ?? vi.fn(async () => KEYS);
  const utils = render(GroupByPicker, { props: { value: props.value ?? [], loadKeys, onChange } });
  return { ...utils, onChange, loadKeys };
}

async function openPicker() {
  await fireEvent.click(screen.getByRole('button', { name: /Group by/ }));
  await tick();
  return screen.findByPlaceholderText('Search or type an attribute key');
}

describe('GroupByPicker', () => {
  it('lists the built-in fields before the sampled keys', async () => {
    setup();
    await openPicker();
    await screen.findByText('http.route');
    const labels = screen.getAllByRole('option').map((o) => o.textContent ?? '');
    const at = (text: string) => labels.findIndex((l) => l.includes(text));
    expect(at('Service')).toBeGreaterThanOrEqual(0);
    expect(at('Service')).toBeLessThan(at('Operation'));
    expect(at('Status')).toBeLessThan(at('http.route'));
    expect(at('Kind')).toBeLessThan(at('db.system'));
  });

  it('renders counts with en-US separators and the resource prefix', async () => {
    setup();
    await openPicker();
    expect(await screen.findByText('1,240')).toBeInTheDocument();
    expect(screen.getByText('resource.deployment.environment')).toBeInTheDocument();
    expect(screen.getByText('98')).toBeInTheDocument();
  });

  it('a resource key emits attr with the resource prefix', async () => {
    const { onChange } = setup();
    await openPicker();
    await fireEvent.click(await screen.findByText('resource.deployment.environment'));
    expect(onChange).toHaveBeenCalledWith(['attr:resource.deployment.environment']);
  });

  it('a span key emits attr without a prefix and a built-in emits its field', async () => {
    const { onChange } = setup({ value: ['service'] });
    await openPicker();
    await fireEvent.click(await screen.findByText('http.route'));
    expect(onChange).toHaveBeenLastCalledWith(['service', 'attr:http.route']);
  });

  it('typing filters the list locally', async () => {
    const { loadKeys } = setup();
    const input = await openPicker();
    await screen.findByText('http.route');
    await fireEvent.input(input, { target: { value: 'db.' } });
    await waitFor(() => expect(screen.queryByText('http.route')).toBeNull());
    expect(screen.getAllByRole('option').some((o) => (o.textContent ?? '').includes('db.system'))).toBe(true);
    expect(loadKeys).toHaveBeenCalledTimes(1);
  });

  it('loadKeys is called once per open', async () => {
    const { loadKeys } = setup();
    const input = await openPicker();
    await screen.findByText('http.route');
    await fireEvent.input(input, { target: { value: 'h' } });
    await fireEvent.input(input, { target: { value: 'ht' } });
    expect(loadKeys).toHaveBeenCalledTimes(1);
  });

  it('the third option is refused with the reason', async () => {
    const { onChange } = setup({ value: ['service', 'kind'] });
    await openPicker();
    expect(await screen.findByText('At most 2 group-by fields')).toBeInTheDocument();
    await fireEvent.click(await screen.findByText('http.route'));
    await fireEvent.click(screen.getByText('Operation'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('free typing adds attr:<text> on Enter', async () => {
    const { onChange } = setup();
    const input = await openPicker();
    await fireEvent.input(input, { target: { value: 'my.key' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith(['attr:my.key']);
  });

  it('free typing at the limit does nothing', async () => {
    const { onChange } = setup({ value: ['service', 'kind'] });
    const input = await openPicker();
    await fireEvent.input(input, { target: { value: 'my.key' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('refuses an empty and a 201 character key', async () => {
    const { onChange } = setup();
    const input = await openPicker();
    await fireEvent.keyDown(input, { key: 'Enter' });
    await fireEvent.input(input, { target: { value: '   ' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    await fireEvent.input(input, { target: { value: 'k'.repeat(201) } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByText('Keys are 1 to 200 characters')).toBeInTheDocument();
    await fireEvent.input(input, { target: { value: 'k'.repeat(200) } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith([`attr:${'k'.repeat(200)}`]);
  });

  it('a failed key list shows a retry and still allows built-ins and typing', async () => {
    const loadKeys = vi
      .fn<() => Promise<SpanAttributeKey[]>>()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(KEYS);
    const { onChange } = setup({ loadKeys });
    const input = await openPicker();
    expect(await screen.findByText('Could not load attribute keys')).toBeInTheDocument();
    await fireEvent.click(screen.getByText('Service'));
    expect(onChange).toHaveBeenCalledWith(['service']);
    await fireEvent.input(input, { target: { value: 'x.y' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith(['attr:x.y']);
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('1,240')).toBeInTheDocument();
    expect(loadKeys).toHaveBeenCalledTimes(2);
  });

  it('shows selected dimensions as chips and removing one emits the shorter list', async () => {
    const { onChange } = setup({ value: ['service', 'attr:resource.deployment.environment'] });
    expect(screen.getByText('Service')).toBeInTheDocument();
    expect(screen.getByText('resource.deployment.environment')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Remove Service from group by' }));
    expect(onChange).toHaveBeenCalledWith(['attr:resource.deployment.environment']);
  });

  it('renders a key with HTML characters as text', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    const { container } = setup({ loadKeys: async () => [{ key: evil, source: 'span', count: 2 }] });
    await openPicker();
    expect(await screen.findByText(evil)).toBeInTheDocument();
    expect(document.body.querySelector('img')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });

  it('keeps the trigger a native button so Enter and Space open it', () => {
    setup();
    const trigger = screen.getByRole('button', { name: /Group by/ });
    expect(trigger.tagName).toBe('BUTTON');
  });
});
