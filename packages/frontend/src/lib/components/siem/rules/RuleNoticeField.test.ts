import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ updateRule: vi.fn() }));
vi.mock('$lib/api/sigma', () => ({ sigmaAPI: h }));
vi.mock('$lib/stores/toast', () => ({ toastStore: { success: vi.fn(), error: vi.fn() } }));

import RuleNoticeField from './RuleNoticeField.svelte';

const notices = { cooldownSeconds: null, held: 0, lastHeldAt: null, lastSentAt: null };
const base = { ruleId: 'r1', organizationId: 'org-1', canManage: true, onSaved: vi.fn() };

beforeEach(() => h.updateRule.mockReset());

describe('RuleNoticeField', () => {
  it('shows the default, and nothing held back when there is nothing', () => {
    render(RuleNoticeField, { ...base, notices });
    expect(screen.getByLabelText('Time between notices')).toHaveTextContent('Default (5 minutes)');
    expect(screen.queryByText(/held back/)).toBeNull();
  });

  it('shows a value that is not one of the usual ones, and what was held back', () => {
    render(RuleNoticeField, { ...base, notices: { ...notices, cooldownSeconds: 90, held: 12, lastHeldAt: '2026-10-01T00:00:00.000Z' } });
    expect(screen.getByLabelText('Time between notices')).toHaveTextContent('90 seconds');
    expect(screen.getByText(/held back since the last one/)).toHaveTextContent('12 notices held back');
  });

  it('a member reads it and cannot change it', () => {
    render(RuleNoticeField, { ...base, canManage: false, notices: { ...notices, cooldownSeconds: 3600 } });
    expect(screen.queryByLabelText('Time between notices')).toBeNull();
    expect(screen.getByText(/Time between notices: 1 hour/)).toBeInTheDocument();
  });
});
