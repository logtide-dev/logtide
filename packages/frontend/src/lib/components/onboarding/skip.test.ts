import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import { get } from 'svelte/store';

const h = vi.hoisted(() => ({
  updateState: vi.fn(),
  setSetupSkipped: vi.fn(),
}));

vi.mock('$lib/api/onboarding', () => ({
  OnboardingAPI: class {
    updateState = h.updateState;
  },
}));
vi.mock('$lib/stores/checklist', () => ({
  checklistStore: { completeItem: vi.fn(), setSetupSkipped: h.setSetupSkipped },
}));

import OnboardingWizard from './OnboardingWizard.svelte';
import { onboardingStore } from '$lib/stores/onboarding';

// jsdom has no Web Animations, which the wizard's transition uses.
Element.prototype.animate ??= () => ({ cancel() {}, finished: Promise.resolve(), onfinish: null }) as unknown as Animation;

beforeEach(() => {
  h.updateState.mockReset().mockResolvedValue({});
  h.setSetupSkipped.mockReset();
});

describe('skipping and coming back', () => {
  it.each(['workspace', 'connect'] as const)('shows Skip setup on the %s step', async (step) => {
    const onSkip = vi.fn();
    render(OnboardingWizard, { props: { step, onSkip } });
    await fireEvent.click(screen.getByRole('button', { name: 'Skip setup' }));
    expect(onSkip).toHaveBeenCalledTimes(1);
  });

  it('has nothing to skip on the last step', () => {
    render(OnboardingWizard, { props: { step: 'done', onSkip: vi.fn() } });
    expect(screen.queryByRole('button', { name: 'Skip setup' })).toBeNull();
  });

  it('remembers the skip, and resume takes it back', async () => {
    await expect(onboardingStore.skip()).resolves.toBe(true);
    expect(h.updateState).toHaveBeenLastCalledWith(expect.objectContaining({ tutorialSkipped: true }));
    expect(h.setSetupSkipped).toHaveBeenLastCalledWith(true);

    await onboardingStore.resume();
    expect(h.updateState).toHaveBeenLastCalledWith({ tutorialSkipped: false, tutorialCompleted: false });
    expect(h.setSetupSkipped).toHaveBeenLastCalledWith(false);
    expect(get(onboardingStore).skipped).toBe(false);
  });

  it('reports a skip that could not be saved', async () => {
    h.updateState.mockRejectedValue(new Error('offline'));
    await expect(onboardingStore.skip()).resolves.toBe(false);
  });
});
