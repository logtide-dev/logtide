import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../../../config/index.js';
import { OrganizationsService } from '../../../modules/organizations/service.js';
import { createTestUser } from '../../helpers/factories.js';
import { db } from '../../../database/index.js';

const cfg = config as { RESERVED_ORGANIZATION_SLUGS?: string };

describe('RESERVED_ORGANIZATION_SLUGS', () => {
  const service = new OrganizationsService();

  beforeEach(() => {
    delete cfg.RESERVED_ORGANIZATION_SLUGS;
  });

  afterEach(() => {
    delete cfg.RESERVED_ORGANIZATION_SLUGS;
  });

  it('behaves as before when unset', async () => {
    const user = await createTestUser();
    const org = await service.createOrganization({ userId: user.id, name: 'Support' });
    expect(org.slug).toBe('support');
    const renamed = await service.updateOrganization(org.id, user.id, { slug: 'www' });
    expect(renamed.slug).toBe('www');
  });

  it('built-in slugs are not suffixed when unset', async () => {
    const user = await createTestUser();
    const org = await service.createOrganization({ userId: user.id, name: 'Admin' });
    expect(org.slug).toBe('admin');
  });

  it('a name-only rename to a reserved name gets a suffixed slug', async () => {
    cfg.RESERVED_ORGANIZATION_SLUGS = 'support,www';
    const user = await createTestUser();
    const org = await service.createOrganization({ userId: user.id, name: 'Plain Org' });
    const renamed = await service.updateOrganization(org.id, user.id, { name: 'Support' });
    expect(renamed.slug).toBe('support-1');
  });

  it('creation skips a reserved slug like a taken one', async () => {
    cfg.RESERVED_ORGANIZATION_SLUGS = 'support,www';
    const user = await createTestUser();
    const org = await service.createOrganization({ userId: user.id, name: 'Support' });
    expect(org.slug).not.toBe('support');
    expect(org.slug).toBe('support-1');
  });

  it('rejects renaming to a reserved slug', async () => {
    cfg.RESERVED_ORGANIZATION_SLUGS = 'support,www';
    const user = await createTestUser();
    const org = await service.createOrganization({ userId: user.id, name: 'Plain Org' });
    await expect(service.updateOrganization(org.id, user.id, { slug: 'www' })).rejects.toThrow(
      '"www" is a reserved slug'
    );
  });

  it('an organization already holding a reserved slug keeps working', async () => {
    const user = await createTestUser();
    const org = await service.createOrganization({ userId: user.id, name: 'Support' });
    expect(org.slug).toBe('support');
    cfg.RESERVED_ORGANIZATION_SLUGS = 'support,www';

    const sameSlug = await service.updateOrganization(org.id, user.id, { slug: 'support', description: 'x' });
    expect(sameSlug.slug).toBe('support');
    const byName = await service.updateOrganization(org.id, user.id, { name: 'Support' });
    expect(byName.slug).toBe('support');
    const row = await db.selectFrom('organizations').select('slug').where('id', '=', org.id).executeTakeFirstOrThrow();
    expect(row.slug).toBe('support');
  });
});
