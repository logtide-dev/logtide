import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../database/connection.js', () => ({ db: {} }));
vi.mock('../../../config/index.js', () => ({ config: {}, isSmtpConfigured: () => false }));
vi.mock('../../../queue/connection.js', () => ({ createQueue: vi.fn() }));

import { noticeMessage, type NoticeRule } from '../../../modules/sigma/support-recheck.js';

const now = new Date('2027-01-31T00:00:00Z');
const rule = (title: string, kind: NoticeRule['support_notice'], daysAgo?: number): NoticeRule => ({
  id: title,
  title,
  support_notice: kind,
  last_fired_at: daysAgo === undefined ? null : new Date(now.getTime() - daysAgo * 86_400_000),
});

describe('the notice to admins', () => {
  it('lists the rules that fired in the last 30 days first, and says so', () => {
    const message = noticeMessage(
      [rule('Alpha', 'disabled'), rule('Beta', 'disabled', 90), rule('Gamma', 'disabled', 2)],
      now
    );
    expect(message).toContain('1 of them fired in the last 30 days and are listed first. Gamma, Alpha, Beta.');
  });

  it('asks the owner to decide about rules that ignore their count', () => {
    const message = noticeMessage([rule('Counter', 'ignores_count', 1), rule('Quiet one', 'quiet')], now);
    expect(message).toContain('ignore their count or time window');
    expect(message).toContain('Please decide');
    expect(message).toContain('for 24 hours');
    expect(message).not.toContain('Turned off');
  });

  it('lists custom rules that may alert less, with their condition', () => {
    const less = { ...rule('Filtered', 'alerts_less', 3), lessCondition: 'sel and not filter' };
    const quiet = { ...rule('Both', 'quiet'), lessCondition: 'a and not b' };
    const off = { ...rule('Off', 'disabled'), lessCondition: 'a and not b' };
    const message = noticeMessage([less, quiet, off], now);
    expect(message).toContain('May alert less');
    expect(message).toContain('(2). Filtered (condition: sel and not filter), Both (condition: a and not b).');
  });

  it('keeps a long list short', () => {
    const rules = Array.from({ length: 25 }, (_, i) => rule(`r${i}`, 'quiet'));
    expect(noticeMessage(rules, now)).toContain('and 15 more');
  });
});
