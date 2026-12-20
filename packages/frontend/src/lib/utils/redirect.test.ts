import { describe, it, expect, beforeEach } from 'vitest';
import { isSafeInternalPath, rememberPostAuthRedirect, safeRedirect, takePostAuthRedirect } from './redirect';

describe('isSafeInternalPath', () => {
  it('accepts a normal in-app path', () => {
    expect(isSafeInternalPath('/dashboard')).toBe(true);
    expect(isSafeInternalPath('/dashboard/projects/1?tab=x')).toBe(true);
    expect(isSafeInternalPath('/')).toBe(true);
  });

  it('rejects empty / nullish values', () => {
    expect(isSafeInternalPath(null)).toBe(false);
    expect(isSafeInternalPath(undefined)).toBe(false);
    expect(isSafeInternalPath('')).toBe(false);
  });

  it('rejects absolute URLs to other origins', () => {
    expect(isSafeInternalPath('https://evil.com')).toBe(false);
    expect(isSafeInternalPath('http://evil.com/path')).toBe(false);
  });

  it('rejects protocol-relative URLs (//evil.com)', () => {
    expect(isSafeInternalPath('//evil.com')).toBe(false);
    expect(isSafeInternalPath('//evil.com/path')).toBe(false);
  });

  it('rejects backslash-smuggled protocol-relative URLs (/\\evil.com)', () => {
    expect(isSafeInternalPath('/\\evil.com')).toBe(false);
  });

  it('rejects values not anchored at the site root', () => {
    expect(isSafeInternalPath('dashboard')).toBe(false);
    expect(isSafeInternalPath(' /dashboard')).toBe(false);
    expect(isSafeInternalPath('javascript:alert(1)')).toBe(false);
  });
});

describe('safeRedirect', () => {
  it('returns the path when safe', () => {
    expect(safeRedirect('/dashboard/projects')).toBe('/dashboard/projects');
  });

  it('falls back to /dashboard for unsafe or missing values', () => {
    expect(safeRedirect(null)).toBe('/dashboard');
    expect(safeRedirect('//evil.com')).toBe('/dashboard');
    expect(safeRedirect('https://evil.com')).toBe('/dashboard');
  });

  it('honors a custom fallback', () => {
    expect(safeRedirect('//evil.com', '/onboarding')).toBe('/onboarding');
  });
});

describe('isSafeInternalPath with characters URL parsing drops', () => {
  it('rejects tabs and newlines that turn a path protocol-relative', () => {
    expect(isSafeInternalPath('/\t/evil.com')).toBe(false);
    expect(isSafeInternalPath('/\n/evil.com')).toBe(false);
    expect(isSafeInternalPath('/\r\n/evil.com')).toBe(false);
  });

  it('still accepts an invitation path', () => {
    expect(isSafeInternalPath('/invite/abc123')).toBe(true);
  });
});

describe('post-auth redirect across an external sign-in', () => {
  beforeEach(() => sessionStorage.clear());

  it('keeps an internal path once', () => {
    rememberPostAuthRedirect('/invite/abc123');
    expect(takePostAuthRedirect()).toBe('/invite/abc123');
    expect(takePostAuthRedirect()).toBeNull();
  });

  it('never stores an external or protocol-relative destination', () => {
    rememberPostAuthRedirect('https://evil.com');
    expect(takePostAuthRedirect()).toBeNull();
    rememberPostAuthRedirect('//evil.com');
    expect(takePostAuthRedirect()).toBeNull();
  });

  it('a missing redirect clears an older one', () => {
    rememberPostAuthRedirect('/invite/old');
    rememberPostAuthRedirect(null);
    expect(takePostAuthRedirect()).toBeNull();
  });

  it('a value planted in storage is checked again on the way out', () => {
    sessionStorage.setItem('logtide.postAuthRedirect', '//evil.com');
    expect(takePostAuthRedirect()).toBeNull();
  });
});
