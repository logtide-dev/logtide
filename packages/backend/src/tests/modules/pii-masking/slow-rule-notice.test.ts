import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { db } from '../../../database/index.js';
import { correlationService } from '../../../modules/correlation/service.js';
import { piiMaskingService } from '../../../modules/pii-masking/service.js';
import { notifySlowRules } from '../../../modules/pii-masking/slow-rule-notice.js';
import { createTestContext, createTestUser } from '../../helpers/factories.js';

const SLOW = '(a|aa)+$';
const SLOW_TEXT = 'a'.repeat(60) + 'b';

let organizationId: string;
let projectId: string;
let ownerId: string;

beforeEach(async () => {
  const ctx = await createTestContext();
  organizationId = ctx.organization.id;
  projectId = ctx.project.id;
  ownerId = ctx.user.id;
});

const notices = (organization: string) =>
  db.selectFrom('notifications').selectAll().where('organization_id', '=', organization).orderBy('title').execute();
const settled = async (organization: string, count: number) => {
  await vi.waitFor(async () => expect(await notices(organization)).toHaveLength(count), { timeout: 5_000 });
  return notices(organization);
};

describe('notice about a slow rule', () => {
  it('goes to the owners and admins of the organization, once', async () => {
    const [admin, member] = [await createTestUser(), await createTestUser()];
    await db
      .insertInto('organization_members')
      .values([
        { organization_id: organizationId, user_id: admin.id, role: 'admin' },
        { organization_id: organizationId, user_id: member.id, role: 'member' },
      ])
      .execute();
    const other = await createTestContext();
    await piiMaskingService.createRule(organizationId, {
      name: 'ends', displayName: 'Ends', patternType: 'custom', regexPattern: SLOW, action: 'redact',
    });
    for (let i = 0; i < 2; i++) {
      const logs = [{ message: SLOW_TEXT + i, service: 'svc', level: 'info' as const }];
      expect(await piiMaskingService.maskLogBatch(logs as never, organizationId, projectId)).toEqual([]);
      expect(logs[0].message).toBe('[REDACTED_ENDS]');
    }
    const sent = await settled(organizationId, 2);
    expect(sent.map((n) => n.user_id).sort()).toEqual([ownerId, admin.id].sort());
    expect(sent[0]).toMatchObject({ type: 'system', title: 'Masking rule "ends" is too slow', metadata: { link: '/dashboard/settings/pii-masking' } });
    expect(sent[0].message).toContain('1 value');
    expect(sent[0].message).toContain('[REDACTED_ENDS]');
    expect(await notices(other.organization.id)).toEqual([]);
  }, 20_000);

  it('tells apart rules, kinds and organizations', async () => {
    const other = await createTestContext();
    notifySlowRules(organizationId, 'masking', new Map([['one', 3], ['two', 1]]));
    notifySlowRules(organizationId, 'identifier', new Map([['one', 1]]));
    notifySlowRules(other.organization.id, 'masking', new Map([['one', 1]]));
    expect((await settled(organizationId, 3)).map((n) => n.title)).toEqual([
      'Identifier pattern "one" is too slow', 'Masking rule "one" is too slow', 'Masking rule "two" is too slow',
    ]);
    await settled(other.organization.id, 1);
  });

  it('an identifier pattern that does not finish finds nothing, and the others go on', async () => {
    const pattern = (name: string, source: string) => ({
      id: randomUUID(), organization_id: organizationId, name, display_name: name, pattern: source, field_names: [], enabled: true, priority: 10,
    });
    await db.insertInto('identifier_patterns').values([pattern('ends', SLOW), pattern('order', '(?<=order )\\w+')]).execute();
    const log = { message: `order X99 ${SLOW_TEXT}`, service: 'svc', level: 'info', time: new Date(), metadata: { note: 'order Z1' } };
    const started = performance.now();
    const found = await correlationService.extractIdentifiersAsync(log as never, organizationId, projectId);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(found).toEqual([
      { type: 'order', value: 'X99', sourceField: 'message' },
      { type: 'order', value: 'Z1', sourceField: 'metadata.note' },
    ]);
    expect((await settled(organizationId, 1))[0].title).toBe('Identifier pattern "ends" is too slow');
  }, 20_000);
});
