import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import TravelDecisionLinks from './TravelDecisionLinks.svelte';

describe('travel decision links', () => {
  it('links to the detector with the user and the places', () => {
    const detection = {
      sourceKind: 'detector',
      ruleId: 'd1',
      matchedFields: { travel_user: 'mario@acme.com', pair: 'it/milan~us/new york' },
    };
    render(TravelDecisionLinks, { detections: [detection, detection] as never });
    expect(screen.getByRole('link', { name: 'Answer for mario@acme.com' })).toHaveAttribute(
      'href',
      '/dashboard/security/detectors/d1?user=mario%40acme.com&a=it%2Fmilan&b=us%2Fnew+york#decisions',
    );
  });

  it('shows nothing for other detections', () => {
    render(TravelDecisionLinks, { detections: [{ sourceKind: 'sigma', matchedFields: {} }] as never });
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});
