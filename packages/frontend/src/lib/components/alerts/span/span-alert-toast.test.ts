import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ withAction: vi.fn() }));
vi.mock('$lib/stores/toast', () => ({ toastStore: { successWithAction: h.withAction } }));

import { announceSpanAlertCreated } from './span-alert-toast';

beforeEach(() => h.withAction.mockClear());

describe('announceSpanAlertCreated', () => {
  it('toasts with a View alert action that opens the rule in the alerts list', () => {
    const navigate = vi.fn();
    announceSpanAlertCreated({ id: 'a b', name: 'x' } as never, navigate);
    expect(h.withAction).toHaveBeenCalledTimes(1);
    const [message, action] = h.withAction.mock.calls[0];
    expect(message).toBe('Span alert created');
    expect(action.label).toBe('View alert');
    action.onClick();
    expect(navigate).toHaveBeenCalledWith('/dashboard/alerts?rule=a%20b');
  });
});
