import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import StepConfig from './StepConfig.svelte';

const geoStep = { type: 'geoip', field: 'client_ip', target: 'geo' } as const;

describe('StepConfig geoip options', () => {
  it('turns short country names on', async () => {
    const onUpdate = vi.fn();
    render(StepConfig, { step: { ...geoStep }, onUpdate });
    await fireEvent.click(screen.getByRole('switch', { name: /short country names/i }));
    expect(onUpdate).toHaveBeenCalledWith({ ...geoStep, shortCountryNames: true });
  });

  it('enables geo_hit with an empty options object', async () => {
    const onUpdate = vi.fn();
    render(StepConfig, { step: { ...geoStep }, onUpdate });
    expect(screen.queryByLabelText('Host field')).toBeNull();
    await fireEvent.click(screen.getByRole('switch', { name: /location and target key/i }));
    expect(onUpdate).toHaveBeenCalledWith({ ...geoStep, hit: {} });
  });

  it('edits the role field and drops blank values', async () => {
    const onUpdate = vi.fn();
    render(StepConfig, { step: { ...geoStep, hit: { hostField: 'host' } }, onUpdate });
    await fireEvent.input(screen.getByLabelText(/role field/i), { target: { value: 'hit_class' } });
    expect(onUpdate).toHaveBeenLastCalledWith({ ...geoStep, hit: { hostField: 'host', roleField: 'hit_class' } });
    await fireEvent.input(screen.getByLabelText('Host field'), { target: { value: '' } });
    expect(onUpdate).toHaveBeenLastCalledWith({ ...geoStep, hit: {} });
  });
});
