import { describe, it, expect } from 'vitest';
import { apiErrorWithCode, capabilityErrorMessage, describeApiError } from './capability-error';

describe('capabilityErrorMessage', () => {
  const FIRST = {
    limit: 'This organization has reached its limit for uptime monitors.',
    denied: "Error tracking is not included in this organization's plan.",
    below: "This check interval is shorter than this organization's plan allows.",
  };
  const CODES = {
    limit: 'capability.monitors.max.limit_reached',
    denied: 'capability.errors.enabled.denied',
    below: 'capability.monitors.min_interval_seconds.below_minimum',
  };
  const ASK = ' Ask an owner or admin of the organization.';

  // [shape, canManage, upgradeEnabled, second sentence]
  const cases: Array<[keyof typeof CODES, boolean, boolean, string]> = [
    ['limit', true, true, ' Upgrade the plan or remove one to continue.'],
    ['limit', true, false, ' Remove one or raise the limit to continue.'],
    ['limit', false, true, ASK],
    ['limit', false, false, ASK],
    ['denied', true, true, ' Upgrade the plan to use it.'],
    ['denied', true, false, ' Ask the administrator of this LogTide instance to enable it.'],
    ['denied', false, true, ASK],
    ['denied', false, false, ASK],
    ['below', true, true, ' Choose a longer interval or upgrade the plan.'],
    ['below', true, false, ' Choose a longer interval.'],
    ['below', false, true, ' Choose a longer interval.'],
    ['below', false, false, ' Choose a longer interval.'],
  ];

  it.each(cases)('%s, manage=%s, upgrade=%s', (shape, canManage, upgrade, second) => {
    expect(capabilityErrorMessage({ code: CODES[shape] }, canManage, upgrade)).toBe(FIRST[shape] + second);
  });

  it('handles keys that contain dots', () => {
    expect(capabilityErrorMessage({ code: 'capability.pii.max_custom_rules.limit_reached' }, true, true)).toBe(
      'This organization has reached its limit for custom PII masking rules. Upgrade the plan or remove one to continue.',
    );
  });

  it('labels a denied web vitals switch for a member', () => {
    expect(capabilityErrorMessage({ code: 'capability.web_vitals.enabled.denied' }, false, true)).toBe(
      "Web vitals is not included in this organization's plan." + ASK,
    );
  });

  it('returns null for anything else', () => {
    expect(capabilityErrorMessage({ code: 'something.else' }, true, true)).toBeNull();
    expect(capabilityErrorMessage({ code: 'capability.monitors.max.other' }, true, true)).toBeNull();
    expect(capabilityErrorMessage({}, true, true)).toBeNull();
    expect(capabilityErrorMessage(null, true, true)).toBeNull();
    expect(capabilityErrorMessage(undefined, true, true)).toBeNull();
  });
});

describe('apiErrorWithCode and describeApiError', () => {
  it('keeps the code on the thrown error', () => {
    const err = apiErrorWithCode({ error: 'raw', code: 'capability.members.max.limit_reached' }, 'fallback');
    expect(err.message).toBe('raw');
    expect(err.code).toBe('capability.members.max.limit_reached');
  });

  it('uses the fallback when the body has no message', () => {
    expect(apiErrorWithCode({}, 'fallback').message).toBe('fallback');
  });

  it('prefers the capability sentence and falls back to the message', () => {
    const denied = apiErrorWithCode({ error: 'raw', code: 'capability.members.max.limit_reached' }, 'x');
    expect(describeApiError(denied, false, false, 'x')).toBe(
      'This organization has reached its limit for members. Ask an owner or admin of the organization.',
    );
    expect(describeApiError(new Error('plain'), true, true, 'x')).toBe('plain');
    expect(describeApiError('weird', true, true, 'x')).toBe('x');
  });
});
