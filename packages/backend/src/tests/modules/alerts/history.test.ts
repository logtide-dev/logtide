import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../database/index.js';
import { createTestContext, createTestAlertRule } from '../../helpers/factories.js';
import { alertsService } from '../../../modules/alerts/service.js';

describe('Alert History', () => {
    beforeEach(async () => {
        await db.deleteFrom('alert_history').execute();
        await db.deleteFrom('alert_rules').execute();
    });

    it('should retrieve alert history for an organization', async () => {
        const { organization, project } = await createTestContext();

        // Create rule
        const rule = await createTestAlertRule({
            organizationId: organization.id,
            projectId: project.id,
            name: 'Test Rule',
        });

        // Create history entry manually
        await db
            .insertInto('alert_history')
            .values({
                rule_id: rule.id,
                triggered_at: new Date(),
                log_count: 10,
                notified: true,
            })
            .returningAll()
            .execute();

        const history = await alertsService.getAlertHistory(organization.id);

        expect(history.total).toBe(1);
        expect(history.history).toHaveLength(1);
        expect(history.history[0].ruleName).toBe('Test Rule');
        expect(history.history[0].logCount).toBe(10);
    });

    it('should filter history by project', async () => {
        const { organization, project } = await createTestContext();

        // Rule for Project 1
        const rule1 = await createTestAlertRule({
            organizationId: organization.id,
            projectId: project.id,
            name: 'Project 1 Rule',
        });

        // Rule for Project 2 (same org)
        const project2 = await db
            .insertInto('projects')
            .values({
                organization_id: organization.id,
                name: 'Project 2',
                slug: `project-2-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
                user_id: organization.owner_id, // Required field
            })
            .returningAll()
            .executeTakeFirstOrThrow();

        const rule2 = await createTestAlertRule({
            organizationId: organization.id,
            projectId: project2.id,
            name: 'Project 2 Rule',
        });

        // Insert history for both
        await db
            .insertInto('alert_history')
            .values([
                {
                    rule_id: rule1.id,
                    triggered_at: new Date(),
                    log_count: 5,
                },
                {
                    rule_id: rule2.id,
                    triggered_at: new Date(),
                    log_count: 8,
                },
            ])
            .returningAll()
            .execute();

        // Filter for Project 1
        const history1 = await alertsService.getAlertHistory(organization.id, {
            projectId: project.id,
        });
        expect(history1.total).toBe(1);
        expect(history1.history[0].ruleName).toBe('Project 1 Rule');

        // Filter for Project 2
        const history2 = await alertsService.getAlertHistory(organization.id, {
            projectId: project2.id,
        });
        expect(history2.total).toBe(1);
        expect(history2.history[0].ruleName).toBe('Project 2 Rule');
    });

    it('filters by rule, and never returns a rule of another organization', async () => {
        const a = await createTestContext();
        const b = await createTestContext();
        const mine = await createTestAlertRule({ organizationId: a.organization.id, projectId: a.project.id, name: 'Mine' });
        const other = await createTestAlertRule({ organizationId: a.organization.id, projectId: a.project.id, name: 'Other' });
        const theirs = await createTestAlertRule({ organizationId: b.organization.id, projectId: b.project.id, name: 'Theirs' });
        await db
            .insertInto('alert_history')
            .values([mine, mine, other, theirs].map((r) => ({ rule_id: r.id, triggered_at: new Date(), log_count: 1 })))
            .execute();

        const own = await alertsService.getAlertHistory(a.organization.id, { ruleId: mine.id });
        expect(own.total).toBe(2);
        expect(own.history.map((h) => h.ruleName)).toEqual(['Mine', 'Mine']);

        const foreign = await alertsService.getAlertHistory(a.organization.id, { ruleId: theirs.id });
        expect(foreign).toMatchObject({ history: [], total: 0 });
    });

    it('should paginate results', async () => {
        const { organization, project } = await createTestContext();

        const rule = await createTestAlertRule({
            organizationId: organization.id,
            projectId: project.id,
            name: 'Pagination Rule',
        });

        // Insert 15 entries
        const entries = Array.from({ length: 15 }).map((_, i) => ({
            rule_id: rule.id,
            triggered_at: new Date(Date.now() - i * 1000), // Different times
            log_count: i,
        }));

        await db.insertInto('alert_history').values(entries).returningAll().execute();

        // Page 1 (limit 10)
        const page1 = await alertsService.getAlertHistory(organization.id, {
            limit: 10,
            offset: 0,
        });
        expect(page1.history).toHaveLength(10);
        expect(page1.total).toBe(15);

        // Page 2 (limit 10, offset 10)
        const page2 = await alertsService.getAlertHistory(organization.id, {
            limit: 10,
            offset: 10,
        });
        expect(page2.history).toHaveLength(5);
        expect(page2.total).toBe(15);
    });

    it('getAlertHistoryForProjects scopes to the given projects and org-wide rules', async () => {
        const { organization, project } = await createTestContext();
        const own = await createTestAlertRule({ organizationId: organization.id, projectId: project.id, name: 'Own' });
        const orgWide = await createTestAlertRule({ organizationId: organization.id, projectId: null, name: 'Wide' });
        const otherOrg = await createTestContext();
        const foreign = await createTestAlertRule({ organizationId: otherOrg.organization.id, projectId: null, name: 'Foreign' });
        for (const r of [own, orgWide, foreign]) {
            await db.insertInto('alert_history').values({ rule_id: r.id, triggered_at: new Date(), log_count: 1, notified: true }).execute();
        }

        const res = await alertsService.getAlertHistoryForProjects({
            organizationId: organization.id, projectIds: [project.id], includeOrgWide: true, limit: 50, offset: 0,
        });
        expect(res.history.map((h) => h.ruleName).sort()).toEqual(['Own', 'Wide']);
        expect(res.total).toBe(2);
    });
});
