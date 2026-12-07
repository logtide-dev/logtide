import { describe, it, expect } from 'vitest';
import { apiErrorWithCode, capabilityErrorMessage, describeApiError } from './capability-error';

const LIMIT = 'This organization has reached its limit for uptime monitors.';

describe('capabilityErrorMessage', () => {
  it('explains a reached limit to an owner or admin', () => {
    expect(capabilityErrorMessage({ code: 'capability.monitors.max.limit_reached' }, true)).toBe(
      `${LIMIT} Upgrade the plan or remove one to continue.`,
    );
  });

  it('points a member to an owner or admin', () => {
    expect(capabilityErrorMessage({ code: 'capability.monitors.max.limit_reached' }, false)).toBe(
      `${LIMIT} Ask an owner or admin of the organization.`,
    );
  });

  it('handles keys that contain dots', () => {
    expect(capabilityErrorMessage({ code: 'capability.pii.max_custom_rules.limit_reached' }, true)).toBe(
      'This organization has reached its limit for custom PII masking rules. Upgrade the plan or remove one to continue.',
    );
  });

  it('explains a denied capability', () => {
    expect(capabilityErrorMessage({ code: 'capability.errors.enabled.denied' }, true)).toBe(
      "Error tracking is not included in this organization's plan. Upgrade the plan to use it.",
    );
    expect(capabilityErrorMessage({ code: 'capability.web_vitals.enabled.denied' }, false)).toBe(
      "Web vitals is not included in this organization's plan. Ask an owner or admin of the organization.",
    );
  });

  it('explains a below-minimum interval', () => {
    const base = "This check interval is shorter than this organization's plan allows.";
    expect(
      capabilityErrorMessage({ code: 'capability.monitors.min_interval_seconds.below_minimum' }, true),
    ).toBe(`${base} Upgrade the plan to use it.`);
    expect(
      capabilityErrorMessage({ code: 'capability.monitors.min_interval_seconds.below_minimum' }, false),
    ).toBe(`${base} Ask an owner or admin of the organization.`);
  });

  it('still explains a limit of zero', () => {
    expect(capabilityErrorMessage({ code: 'capability.monitors.max.limit_reached' }, false)).toContain(LIMIT);
  });

  it('returns null for anything else', () => {
    expect(capabilityErrorMessage({ code: 'something.else' }, true)).toBeNull();
    expect(capabilityErrorMessage({ code: 'capability.monitors.max.other' }, true)).toBeNull();
    expect(capabilityErrorMessage({}, true)).toBeNull();
    expect(capabilityErrorMessage(null, true)).toBeNull();
    expect(capabilityErrorMessage(undefined, true)).toBeNull();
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
    expect(describeApiError(denied, false, 'x')).toBe(
      'This organization has reached its limit for members. Ask an owner or admin of the organization.',
    );
    expect(describeApiError(new Error('plain'), true, 'x')).toBe('plain');
    expect(describeApiError('weird', true, 'x')).toBe('x');
  });
});
