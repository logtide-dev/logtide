import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { randomBytes } from 'node:crypto';
import { config } from '../../../config/index.js';
import { sealConfig, openConfig } from '../../../modules/notification-channels/channel-secrets.js';

const mutable = config as { LOGTIDE_ENCRYPTION_KEY?: string };
const ROW = { organizationId: 'org-1', rowId: 'row-1' };

describe('channel secrets', () => {
  beforeEach(() => {
    mutable.LOGTIDE_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  });
  afterEach(() => {
    mutable.LOGTIDE_ENCRYPTION_KEY = undefined;
  });

  it('does not open two secrets of one row when they were swapped', () => {
    const sealed = sealConfig('pushover', { userKey: 'user', appToken: 'app' }, ROW);
    expect(openConfig('pushover', sealed, ROW)).toEqual({ ok: true, config: { userKey: 'user', appToken: 'app' } });
    const swapped = { userKey: sealed.appToken, appToken: sealed.userKey };
    expect(openConfig('pushover', swapped, ROW)).toEqual({ ok: false, reason: 'corrupt' });
  });
});
