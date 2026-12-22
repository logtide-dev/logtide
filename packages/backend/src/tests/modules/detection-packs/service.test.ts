import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../database/index.js';
import { DetectionPacksService } from '../../../modules/detection-packs/service.js';
import { DETECTION_PACKS, getPackById } from '../../../modules/detection-packs/pack-definitions.js';
import { createTestContext, createTestLog } from '../../helpers/factories.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import { setRuleState } from '../../../modules/sigma/rule-state.js';
import { SigmaDetectionEngine } from '../../../modules/sigma/detection-engine.js';
import { capabilities } from '../../../capabilities/facade.js';

describe('DetectionPacksService', () => {
    let service: DetectionPacksService;

    beforeEach(async () => {
        service = new DetectionPacksService();

        // Clean up in correct order (respecting foreign keys)
        await db.deleteFrom('detection_pack_activations').execute();
        await db.deleteFrom('logs').execute();
        await db.deleteFrom('alert_history').execute();
        await db.deleteFrom('sigma_rules').execute();
        await db.deleteFrom('alert_rules').execute();
        await db.deleteFrom('api_keys').execute();
        await db.deleteFrom('notifications').execute();
        await db.deleteFrom('organization_members').execute();
        await db.deleteFrom('projects').execute();
        await db.deleteFrom('organizations').execute();
        await db.deleteFrom('sessions').execute();
        await db.deleteFrom('users').execute();
    });

    describe('listPacksWithStatus', () => {
        it('should return all packs with disabled status when none enabled', async () => {
            const { organization } = await createTestContext();

            const packs = await service.listPacksWithStatus(organization.id);

            expect(packs).toHaveLength(DETECTION_PACKS.length);
            for (const pack of packs) {
                expect(pack.enabled).toBe(false);
                expect(pack.activatedAt).toBeNull();
                expect(pack.customThresholds).toBeNull();
                expect(pack.generatedRulesCount).toBe(0);
            }
        });

        it('should return enabled status for activated pack', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'startup-reliability');

            const packs = await service.listPacksWithStatus(organization.id);

            const reliabilityPack = packs.find((p) => p.id === 'startup-reliability');
            expect(reliabilityPack?.enabled).toBe(true);
            expect(reliabilityPack?.activatedAt).toBeDefined();
            expect(reliabilityPack?.generatedRulesCount).toBeGreaterThan(0);
        });

        it('should return correct count of generated rules', async () => {
            const { organization } = await createTestContext();

            const packDef = getPackById('startup-reliability');
            await service.enablePack(organization.id, 'startup-reliability');

            const packs = await service.listPacksWithStatus(organization.id);

            const reliabilityPack = packs.find((p) => p.id === 'startup-reliability');
            expect(reliabilityPack?.generatedRulesCount).toBe(packDef!.rules.length);
        });

        it('should not mix packs between organizations', async () => {
            const { organization: org1 } = await createTestContext();
            const { organization: org2 } = await createTestContext();

            await service.enablePack(org1.id, 'startup-reliability');

            const packs1 = await service.listPacksWithStatus(org1.id);
            const packs2 = await service.listPacksWithStatus(org2.id);

            const pack1 = packs1.find((p) => p.id === 'startup-reliability');
            const pack2 = packs2.find((p) => p.id === 'startup-reliability');

            expect(pack1?.enabled).toBe(true);
            expect(pack2?.enabled).toBe(false);
        });

        it('should return custom thresholds when set', async () => {
            const { organization } = await createTestContext();
            const customThresholds = {
                'high-error-rate': { level: 'critical' as const },
            };

            await service.enablePack(organization.id, 'startup-reliability', customThresholds);

            const packs = await service.listPacksWithStatus(organization.id);

            const reliabilityPack = packs.find((p) => p.id === 'startup-reliability');
            expect(reliabilityPack?.customThresholds).toEqual(customThresholds);
        });
    });

    describe('getPackWithStatus', () => {
        it('should return null for non-existent pack', async () => {
            const { organization } = await createTestContext();

            const pack = await service.getPackWithStatus(organization.id, 'non-existent');

            expect(pack).toBeNull();
        });

        it('should return pack with disabled status when not enabled', async () => {
            const { organization } = await createTestContext();

            const pack = await service.getPackWithStatus(organization.id, 'startup-reliability');

            expect(pack).toBeDefined();
            expect(pack?.id).toBe('startup-reliability');
            expect(pack?.enabled).toBe(false);
            expect(pack?.activatedAt).toBeNull();
            expect(pack?.generatedRulesCount).toBe(0);
        });

        it('should return pack with enabled status when activated', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'startup-reliability');
            const pack = await service.getPackWithStatus(organization.id, 'startup-reliability');

            expect(pack?.enabled).toBe(true);
            expect(pack?.activatedAt).toBeDefined();
        });

        it('should return correct generatedRulesCount', async () => {
            const { organization } = await createTestContext();
            const packDef = getPackById('startup-reliability');

            await service.enablePack(organization.id, 'startup-reliability');
            const pack = await service.getPackWithStatus(organization.id, 'startup-reliability');

            expect(pack?.generatedRulesCount).toBe(packDef!.rules.length);
        });
    });

    describe('enablePack', () => {
        it('should enable a pack successfully', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'startup-reliability');

            const activation = await service.getActivation(organization.id, 'startup-reliability');
            expect(activation).toBeDefined();
            expect(activation?.enabled).toBe(true);
        });

        it('should throw error for non-existent pack', async () => {
            const { organization } = await createTestContext();

            await expect(
                service.enablePack(organization.id, 'non-existent')
            ).rejects.toThrow('Pack not found: non-existent');
        });

        it('should throw error when pack already enabled', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'startup-reliability');

            await expect(
                service.enablePack(organization.id, 'startup-reliability')
            ).rejects.toThrow('Pack already enabled: startup-reliability');
        });

        it('should create sigma rules for the pack', async () => {
            const { organization } = await createTestContext();
            const packDef = getPackById('startup-reliability');

            await service.enablePack(organization.id, 'startup-reliability');

            const sigmaRules = await db
                .selectFrom('sigma_rules')
                .selectAll()
                .where('organization_id', '=', organization.id)
                .where('sigma_id', 'like', 'pack-startup-reliability-%')
                .execute();

            expect(sigmaRules).toHaveLength(packDef!.rules.length);
        });

        it('should create sigma rules with correct sigma_id format', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'startup-reliability');

            const sigmaRules = await db
                .selectFrom('sigma_rules')
                .select(['sigma_id'])
                .where('organization_id', '=', organization.id)
                .where('sigma_id', 'like', 'pack-startup-reliability-%')
                .execute();

            for (const rule of sigmaRules) {
                expect(rule.sigma_id).toMatch(/^pack-startup-reliability-/);
            }
        });

        it('should set email recipients on sigma rules', async () => {
            const { organization } = await createTestContext();
            const emails = ['test@example.com', 'alert@example.com'];

            await service.enablePack(
                organization.id,
                'startup-reliability',
                undefined,
                emails
            );

            const sigmaRules = await db
                .selectFrom('sigma_rules')
                .select(['email_recipients'])
                .where('organization_id', '=', organization.id)
                .where('sigma_id', 'like', 'pack-startup-reliability-%')
                .execute();

            for (const rule of sigmaRules) {
                expect(rule.email_recipients).toEqual(emails);
            }
        });

        it('should set webhook URL on sigma rules', async () => {
            const { organization } = await createTestContext();
            const webhookUrl = 'https://hooks.slack.com/test';

            await service.enablePack(
                organization.id,
                'startup-reliability',
                undefined,
                undefined,
                webhookUrl
            );

            const sigmaRules = await db
                .selectFrom('sigma_rules')
                .select(['webhook_url'])
                .where('organization_id', '=', organization.id)
                .where('sigma_id', 'like', 'pack-startup-reliability-%')
                .execute();

            for (const rule of sigmaRules) {
                expect(rule.webhook_url).toBe(webhookUrl);
            }
        });

        it('should apply custom thresholds', async () => {
            const { organization } = await createTestContext();
            const customThresholds = {
                'high-error-rate': { level: 'critical' as const },
            };

            await service.enablePack(organization.id, 'startup-reliability', customThresholds);

            const sigmaRule = await db
                .selectFrom('sigma_rules')
                .select(['level'])
                .where('organization_id', '=', organization.id)
                .where('sigma_id', '=', 'pack-startup-reliability-high-error-rate')
                .executeTakeFirst();

            expect(sigmaRule?.level).toBe('critical');
        });

        it('should enable sigma rules by default', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'startup-reliability');

            const sigmaRules = await db
                .selectFrom('sigma_rules')
                .select(['enabled'])
                .where('organization_id', '=', organization.id)
                .where('sigma_id', 'like', 'pack-startup-reliability-%')
                .execute();

            for (const rule of sigmaRules) {
                expect(rule.enabled).toBe(true);
            }
        });

        it('should extract MITRE tactics and techniques from tags', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'auth-security');

            const sigmaRule = await db
                .selectFrom('sigma_rules')
                .select(['mitre_tactics', 'mitre_techniques'])
                .where('organization_id', '=', organization.id)
                .where('sigma_id', '=', 'pack-auth-security-brute-force-detection')
                .executeTakeFirst();

            // The brute force rule has attack.credential_access and attack.t1110.001
            expect(sigmaRule?.mitre_tactics).toContain('credential_access');
            expect(sigmaRule?.mitre_techniques?.some((t: string) => t.startsWith('T1110'))).toBe(true);
        });

        it('should allow re-enabling a disabled pack', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'startup-reliability');
            await service.disablePack(organization.id, 'startup-reliability');
            await service.enablePack(organization.id, 'startup-reliability');

            const activation = await service.getActivation(organization.id, 'startup-reliability');
            expect(activation?.enabled).toBe(true);
        });
    });

    describe('disablePack', () => {
        it('should disable an enabled pack', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'startup-reliability');
            await service.disablePack(organization.id, 'startup-reliability');

            const activation = await service.getActivation(organization.id, 'startup-reliability');
            expect(activation?.enabled).toBe(false);
        });

        it('should throw error for non-existent pack', async () => {
            const { organization } = await createTestContext();

            await expect(
                service.disablePack(organization.id, 'non-existent')
            ).rejects.toThrow('Pack not found: non-existent');
        });

        it('should throw error when pack not enabled', async () => {
            const { organization } = await createTestContext();

            await expect(
                service.disablePack(organization.id, 'startup-reliability')
            ).rejects.toThrow('Pack is not enabled: startup-reliability');
        });

        it('should keep sigma rules, turned off, when disabling', async () => {
            const { organization } = await createTestContext();
            const packDef = getPackById('startup-reliability');

            await service.enablePack(organization.id, 'startup-reliability');
            await service.disablePack(organization.id, 'startup-reliability');

            const sigmaRules = await db
                .selectFrom('sigma_rules')
                .selectAll()
                .where('organization_id', '=', organization.id)
                .where('sigma_id', 'like', 'pack-startup-reliability-%')
                .execute();

            expect(sigmaRules).toHaveLength(packDef!.rules.length);
            expect(sigmaRules.every((r) => r.enabled === false)).toBe(true);
        });

        it('should not affect other packs when disabling', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'startup-reliability');
            await service.enablePack(organization.id, 'auth-security');
            await service.disablePack(organization.id, 'startup-reliability');

            const pack1 = await service.getPackWithStatus(organization.id, 'startup-reliability');
            const pack2 = await service.getPackWithStatus(organization.id, 'auth-security');

            expect(pack1?.enabled).toBe(false);
            expect(pack2?.enabled).toBe(true);
        });

        it('should not affect sigma rules from other packs', async () => {
            const { organization } = await createTestContext();
            const authPackDef = getPackById('auth-security');

            await service.enablePack(organization.id, 'startup-reliability');
            await service.enablePack(organization.id, 'auth-security');
            await service.disablePack(organization.id, 'startup-reliability');

            const authSigmaRules = await db
                .selectFrom('sigma_rules')
                .selectAll()
                .where('organization_id', '=', organization.id)
                .where('sigma_id', 'like', 'pack-auth-security-%')
                .execute();

            expect(authSigmaRules).toHaveLength(authPackDef!.rules.length);
        });
    });

    describe('updatePackThresholds', () => {
        it('should update thresholds for an enabled pack', async () => {
            const { organization } = await createTestContext();
            const newThresholds = {
                'high-error-rate': { level: 'medium' as const },
            };

            await service.enablePack(organization.id, 'startup-reliability');
            await service.updatePackThresholds(organization.id, 'startup-reliability', newThresholds);

            const activation = await service.getActivation(organization.id, 'startup-reliability');
            expect(activation?.customThresholds).toEqual(newThresholds);
        });

        it('should throw error for non-existent pack', async () => {
            const { organization } = await createTestContext();

            await expect(
                service.updatePackThresholds(organization.id, 'non-existent', {})
            ).rejects.toThrow('Pack not found: non-existent');
        });

        it('should update sigma rule levels when threshold level changes', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'startup-reliability');
            await service.updatePackThresholds(organization.id, 'startup-reliability', {
                'high-error-rate': { level: 'low' as const },
            });

            const sigmaRule = await db
                .selectFrom('sigma_rules')
                .select(['level'])
                .where('organization_id', '=', organization.id)
                .where('sigma_id', '=', 'pack-startup-reliability-high-error-rate')
                .executeTakeFirst();

            expect(sigmaRule?.level).toBe('low');
        });

        it('should not update rules without threshold override', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'startup-reliability');

            const originalRule = await db
                .selectFrom('sigma_rules')
                .select(['level', 'updated_at'])
                .where('sigma_id', '=', 'pack-startup-reliability-critical-errors')
                .where('organization_id', '=', organization.id)
                .executeTakeFirst();

            await service.updatePackThresholds(organization.id, 'startup-reliability', {
                'high-error-rate': { level: 'low' as const },
            });

            const unchangedRule = await db
                .selectFrom('sigma_rules')
                .select(['level'])
                .where('sigma_id', '=', 'pack-startup-reliability-critical-errors')
                .where('organization_id', '=', organization.id)
                .executeTakeFirst();

            expect(unchangedRule?.level).toBe(originalRule?.level);
        });
    });

    describe('getActivation', () => {
        it('should return null when no activation exists', async () => {
            const { organization } = await createTestContext();

            const activation = await service.getActivation(organization.id, 'startup-reliability');

            expect(activation).toBeNull();
        });

        it('should return activation record when exists', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'startup-reliability');

            const activation = await service.getActivation(organization.id, 'startup-reliability');

            expect(activation).toBeDefined();
            expect(activation?.organizationId).toBe(organization.id);
            expect(activation?.packId).toBe('startup-reliability');
            expect(activation?.enabled).toBe(true);
            expect(activation?.activatedAt).toBeInstanceOf(Date);
            expect(activation?.updatedAt).toBeInstanceOf(Date);
        });

        it('should return correct enabled state after disable', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'startup-reliability');
            await service.disablePack(organization.id, 'startup-reliability');

            const activation = await service.getActivation(organization.id, 'startup-reliability');

            expect(activation?.enabled).toBe(false);
        });

        it('should return custom thresholds when set', async () => {
            const { organization } = await createTestContext();
            const thresholds = {
                'high-error-rate': { level: 'critical' as const },
            };

            await service.enablePack(organization.id, 'startup-reliability', thresholds);

            const activation = await service.getActivation(organization.id, 'startup-reliability');

            expect(activation?.customThresholds).toEqual(thresholds);
        });
    });

    describe('extractMitreTags (via enablePack)', () => {
        it('should extract tactics from tags', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'startup-reliability');

            // The high-error-rate rule has 'attack.impact' tag
            const sigmaRule = await db
                .selectFrom('sigma_rules')
                .select(['mitre_tactics'])
                .where('organization_id', '=', organization.id)
                .where('sigma_id', '=', 'pack-startup-reliability-high-error-rate')
                .executeTakeFirst();

            expect(sigmaRule?.mitre_tactics).toContain('impact');
        });

        it('should extract techniques from tags', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'startup-reliability');

            // The high-error-rate rule has 'attack.t1499' tag
            const sigmaRule = await db
                .selectFrom('sigma_rules')
                .select(['mitre_techniques'])
                .where('organization_id', '=', organization.id)
                .where('sigma_id', '=', 'pack-startup-reliability-high-error-rate')
                .executeTakeFirst();

            expect(sigmaRule?.mitre_techniques).toContain('T1499');
        });

        it('should handle rules without tags', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'startup-reliability');

            // Critical errors rule has only 'attack.impact' (no technique)
            const sigmaRule = await db
                .selectFrom('sigma_rules')
                .select(['mitre_tactics', 'mitre_techniques'])
                .where('organization_id', '=', organization.id)
                .where('sigma_id', '=', 'pack-startup-reliability-critical-errors')
                .executeTakeFirst();

            expect(sigmaRule?.mitre_tactics).toContain('impact');
            // No techniques for this rule
        });

        it('should handle sub-techniques (t1234.001 format)', async () => {
            const { organization } = await createTestContext();

            await service.enablePack(organization.id, 'auth-security');

            // The brute-force-detection rule has attack.t1110.001
            const sigmaRule = await db
                .selectFrom('sigma_rules')
                .select(['mitre_techniques'])
                .where('organization_id', '=', organization.id)
                .where('sigma_id', '=', 'pack-auth-security-brute-force-detection')
                .executeTakeFirst();

            expect(sigmaRule?.mitre_techniques?.some((t: string) => t.includes('.'))).toBe(true);
        });
    });

    describe('Organization isolation', () => {
        it('should isolate pack activations between organizations', async () => {
            const { organization: org1 } = await createTestContext();
            const { organization: org2 } = await createTestContext();

            await service.enablePack(org1.id, 'startup-reliability');

            const activation1 = await service.getActivation(org1.id, 'startup-reliability');
            const activation2 = await service.getActivation(org2.id, 'startup-reliability');

            expect(activation1?.enabled).toBe(true);
            expect(activation2).toBeNull();
        });

        it('should isolate sigma rules between organizations', async () => {
            const { organization: org1 } = await createTestContext();
            const { organization: org2 } = await createTestContext();

            await service.enablePack(org1.id, 'startup-reliability');

            const org1Rules = await db
                .selectFrom('sigma_rules')
                .selectAll()
                .where('organization_id', '=', org1.id)
                .where('sigma_id', 'like', 'pack-%')
                .execute();

            const org2Rules = await db
                .selectFrom('sigma_rules')
                .selectAll()
                .where('organization_id', '=', org2.id)
                .where('sigma_id', 'like', 'pack-%')
                .execute();

            expect(org1Rules.length).toBeGreaterThan(0);
            expect(org2Rules.length).toBe(0);
        });

        it('should allow same pack to be enabled in different orgs', async () => {
            const { organization: org1 } = await createTestContext();
            const { organization: org2 } = await createTestContext();

            await service.enablePack(org1.id, 'startup-reliability');
            await service.enablePack(org2.id, 'startup-reliability');

            const pack1 = await service.getPackWithStatus(org1.id, 'startup-reliability');
            const pack2 = await service.getPackWithStatus(org2.id, 'startup-reliability');

            expect(pack1?.enabled).toBe(true);
            expect(pack2?.enabled).toBe(true);
        });
    });

    describe('disable/enable cycle keeps rule data', () => {
        const PACK = 'startup-reliability';

        async function packRules(orgId: string) {
            return db
                .selectFrom('sigma_rules')
                .selectAll()
                .where('organization_id', '=', orgId)
                .where('sigma_id', 'like', `pack-${PACK}-%`)
                .execute();
        }

        async function mkChannel(orgId: string, name = 'Mail') {
            return notificationChannelsService.createChannel(orgId, {
                name,
                type: 'email',
                config: { recipients: ['ops@example.com'] },
            });
        }

        it('keeps detection events, exceptions and channel links across disable and enable', async () => {
            const { organization, project } = await createTestContext();
            const channel = await mkChannel(organization.id);
            await service.enablePack(organization.id, PACK, undefined, undefined, undefined, [channel.id]);

            const [rule] = await packRules(organization.id);
            const log = await createTestLog({ projectId: project.id, level: 'error' });
            await db.insertInto('detection_events').values({
                organization_id: organization.id,
                project_id: project.id,
                sigma_rule_id: rule.id,
                log_id: log.id,
                severity: 'high',
                rule_title: rule.title,
                service: 'svc',
                log_level: 'error',
                log_message: 'boom',
                time: new Date(),
            }).execute();
            await db.insertInto('sigma_rule_exceptions').values({
                organization_id: organization.id,
                sigma_rule_id: rule.id,
                conditions: JSON.stringify([{ field: 'service', operator: 'equals', values: ['svc'] }]),
                reason: 'hand written',
            }).execute();

            await service.disablePack(organization.id, PACK);
            await service.enablePack(organization.id, PACK);

            const events = await db.selectFrom('detection_events').select('id').where('sigma_rule_id', '=', rule.id).execute();
            const exceptions = await db.selectFrom('sigma_rule_exceptions').select('id').where('sigma_rule_id', '=', rule.id).execute();
            const links = await db.selectFrom('sigma_rule_channels').select('channel_id').where('sigma_rule_id', '=', rule.id).execute();
            expect(events).toHaveLength(1);
            expect(exceptions).toHaveLength(1);
            expect(links.map((l) => l.channel_id)).toEqual([channel.id]);
            const after = await packRules(organization.id);
            expect(after.find((r) => r.id === rule.id)?.enabled).toBe(true);
        });

        it('the real detection engine rule loading skips a disabled pack and loads it again once enabled', async () => {
            const { organization } = await createTestContext();
            const load = (orgId: string) => (SigmaDetectionEngine as any).loadActiveRules(orgId) as Promise<{ id: string }[]>;
            await service.enablePack(organization.id, PACK);
            const total = getPackById(PACK)!.rules.length;
            expect(await load(organization.id)).toHaveLength(total);

            await service.disablePack(organization.id, PACK);
            expect(await load(organization.id)).toHaveLength(0);

            await service.enablePack(organization.id, PACK);
            expect(await load(organization.id)).toHaveLength(total);
        });

        it('enabling twice around a disable does not duplicate rules and inserts missing ones', async () => {
            const { organization } = await createTestContext();
            const packDef = getPackById(PACK)!;
            await service.enablePack(organization.id, PACK);
            // Simulate a rule the pack definition gained after the first activation
            await db
                .deleteFrom('sigma_rules')
                .where('organization_id', '=', organization.id)
                .where('sigma_id', '=', `pack-${PACK}-${packDef.rules[0].id}`)
                .execute();
            await service.disablePack(organization.id, PACK);
            await service.enablePack(organization.id, PACK);
            await service.disablePack(organization.id, PACK);
            await service.enablePack(organization.id, PACK);

            const rules = await packRules(organization.id);
            expect(rules).toHaveLength(packDef.rules.length);
            expect(new Set(rules.map((r) => r.sigma_id)).size).toBe(packDef.rules.length);
            expect(rules.every((r) => r.enabled)).toBe(true);
        });

        it('refreshes thresholds from the new activation on re-enable', async () => {
            const { organization } = await createTestContext();
            const packDef = getPackById(PACK)!;
            const ruleId = packDef.rules[0].id;
            await service.enablePack(organization.id, PACK);
            await service.disablePack(organization.id, PACK);
            await service.enablePack(organization.id, PACK, { [ruleId]: { level: 'low' } });

            const rule = await db
                .selectFrom('sigma_rules')
                .select('level')
                .where('organization_id', '=', organization.id)
                .where('sigma_id', '=', `pack-${PACK}-${ruleId}`)
                .executeTakeFirstOrThrow();
            expect(rule.level).toBe('low');
        });

        it('keeps channel links when channelIds is not passed and replaces them when it is', async () => {
            const { organization } = await createTestContext();
            const a = await mkChannel(organization.id, 'A');
            const b = await mkChannel(organization.id, 'B');
            const total = getPackById(PACK)!.rules.length;
            await service.enablePack(organization.id, PACK, undefined, undefined, undefined, [a.id]);
            await service.disablePack(organization.id, PACK);
            await service.enablePack(organization.id, PACK);
            let links = await db.selectFrom('sigma_rule_channels').select('channel_id').execute();
            expect(links.every((l) => l.channel_id === a.id)).toBe(true);
            expect(links.length).toBe(total);

            await service.disablePack(organization.id, PACK);
            await service.enablePack(organization.id, PACK, undefined, undefined, undefined, [b.id]);
            links = await db.selectFrom('sigma_rule_channels').select('channel_id').execute();
            expect(links.every((l) => l.channel_id === b.id)).toBe(true);
            expect(links.length).toBe(total);
        });

        it('refuses a channel of another organization and writes nothing', async () => {
            const { organization } = await createTestContext();
            const other = await createTestContext();
            const foreign = await mkChannel(other.organization.id, 'Foreign');

            await expect(
                service.enablePack(organization.id, PACK, undefined, undefined, undefined, [foreign.id])
            ).rejects.toThrow('do not belong to this organization');

            expect(await packRules(organization.id)).toHaveLength(0);
            expect(await service.getActivation(organization.id, PACK)).toBeNull();
        });

        it('refuses to enable when the active rule limit would be exceeded, nothing written', async () => {
            const { organization } = await createTestContext();
            await db
                .insertInto('organization_entitlements')
                .values({ organization_id: organization.id, capability: 'sigma.max_active_rules', enabled: null, limit_value: 1 })
                .execute();
            capabilities.invalidate(organization.id);

            await expect(service.enablePack(organization.id, PACK)).rejects.toMatchObject({
                code: 'capability.sigma.max_active_rules.limit_reached',
            });
            expect(await packRules(organization.id)).toHaveLength(0);
            expect(await service.getActivation(organization.id, PACK)).toBeNull();
        });

        it('never touches a user rule with a pack- prefixed id that is not in the definition', async () => {
            const { organization } = await createTestContext();
            const mine = await db
                .insertInto('sigma_rules')
                .values({
                    organization_id: organization.id,
                    sigma_id: `pack-${PACK}-user-made`,
                    title: 'Mine',
                    level: 'low',
                    status: 'stable',
                    logsource: JSON.stringify({ product: 'linux' }),
                    detection: JSON.stringify({ selection: { a: 'b' }, condition: 'selection' }),
                    enabled: true,
                } as never)
                .returning('id')
                .executeTakeFirstOrThrow();

            await service.enablePack(organization.id, PACK);

            const row = await db.selectFrom('sigma_rules').selectAll().where('id', '=', mine.id).executeTakeFirstOrThrow();
            expect(row.title).toBe('Mine');
            expect(row.level).toBe('low');
            expect(row.enabled).toBe(true);
            expect(row.conversion_notes).toBeNull();
        });

        it('keeps the definition and YAML of an edited pack rule across disable and enable', async () => {
            const { organization } = await createTestContext();
            const packDef = getPackById(PACK)!;
            const ruleId = packDef.rules[0].id;
            const sigmaId = `pack-${PACK}-${ruleId}`;
            await service.enablePack(organization.id, PACK);
            const custom = { selection: { message: 'edited' }, condition: 'selection' };
            await db
                .updateTable('sigma_rules')
                .set({
                    raw_yaml: 'title: Edited by user',
                    detection: JSON.stringify(custom) as never,
                    title: 'Edited by user',
                })
                .where('organization_id', '=', organization.id)
                .where('sigma_id', '=', sigmaId)
                .execute();

            await service.disablePack(organization.id, PACK);
            await service.enablePack(organization.id, PACK, { [ruleId]: { level: 'low' } });

            const row = await db
                .selectFrom('sigma_rules')
                .selectAll()
                .where('organization_id', '=', organization.id)
                .where('sigma_id', '=', sigmaId)
                .executeTakeFirstOrThrow();
            expect(row.enabled).toBe(true);
            expect(row.raw_yaml).toBe('title: Edited by user');
            expect(row.title).toBe('Edited by user');
            expect(row.detection).toEqual(custom);
            expect(row.level).toBe('low');
        });

        it('leaves a stale rule (no longer in the definition) disabled and does not count it', async () => {
            const { organization } = await createTestContext();
            const packDef = getPackById(PACK)!;
            await service.enablePack(organization.id, PACK);
            await db
                .insertInto('sigma_rules')
                .values({
                    organization_id: organization.id,
                    sigma_id: `pack-${PACK}-removed-rule`,
                    title: 'Stale',
                    level: 'low',
                    status: 'stable',
                    logsource: JSON.stringify({ product: 'linux' }),
                    detection: JSON.stringify({ selection: { a: 'b' }, condition: 'selection' }),
                    enabled: true,
                } as never)
                .execute();
            await service.disablePack(organization.id, PACK);
            await service.enablePack(organization.id, PACK);

            const stale = await db
                .selectFrom('sigma_rules')
                .select('enabled')
                .where('organization_id', '=', organization.id)
                .where('sigma_id', '=', `pack-${PACK}-removed-rule`)
                .executeTakeFirstOrThrow();
            expect(stale.enabled).toBe(false);
            const status = await service.getPackWithStatus(organization.id, PACK);
            expect(status?.generatedRulesCount).toBe(packDef.rules.length);
            const listed = (await service.listPacksWithStatus(organization.id)).find((p) => p.id === PACK);
            expect(listed?.generatedRulesCount).toBe(packDef.rules.length);
        });

        it('reports already enabled when the activation exists and writes no rules', async () => {
            const { organization } = await createTestContext();
            await db
                .insertInto('detection_pack_activations')
                .values({ organization_id: organization.id, pack_id: PACK, enabled: true })
                .execute();
            await expect(service.enablePack(organization.id, PACK)).rejects.toThrow('already enabled');
            expect(await packRules(organization.id)).toHaveLength(0);
        });

        it('turns a unique violation on the activation insert into already enabled', async () => {
            const { organization } = await createTestContext();
            const realTransaction = db.transaction.bind(db);
            let calls = 0;
            const spy = vi.spyOn(db, 'transaction').mockImplementation((() => {
                calls++;
                // call 1 is the limit lock; call 2 is the write transaction, where another request "won" the insert
                if (calls === 2) {
                    return { execute: async () => { throw Object.assign(new Error('duplicate key value'), { code: '23505' }); } };
                }
                return realTransaction();
            }) as never);
            try {
                await expect(service.enablePack(organization.id, PACK)).rejects.toThrow('already enabled');
            } finally {
                spy.mockRestore();
            }
        });

        it('lets a re-enable fit exactly in the limit (disabled rules count once enabled)', async () => {
            const { organization } = await createTestContext();
            const total = getPackById(PACK)!.rules.length;
            await service.enablePack(organization.id, PACK);
            await service.disablePack(organization.id, PACK);
            await db
                .insertInto('organization_entitlements')
                .values({ organization_id: organization.id, capability: 'sigma.max_active_rules', enabled: null, limit_value: total })
                .execute();
            capabilities.invalidate(organization.id);

            await service.enablePack(organization.id, PACK);
            expect((await packRules(organization.id)).every((r) => r.enabled)).toBe(true);
        });

        it('starts in test when asked, and then in production like before', async () => {
            const { organization, user } = await createTestContext();
            await service.enablePack(organization.id, PACK, undefined, undefined, undefined, undefined, { startInTest: true, userId: user.id });
            expect((await packRules(organization.id)).every((r) => r.state === 'test' && !r.enabled && r.state_changed_by === user.id)).toBe(true);

            const { organization: other } = await createTestContext();
            await service.enablePack(other.id, PACK);
            expect((await packRules(other.id)).every((r) => r.state === 'production')).toBe(true);
        });

        it('gives every rule back the state it had when the pack was switched off', async () => {
            const { organization } = await createTestContext();
            await service.enablePack(organization.id, PACK);
            const [first, second, third, ...rest] = await packRules(organization.id);
            const set = (id: string, state: 'test' | 'off' | 'draft') =>
                setRuleState([id], state, { organizationId: organization.id, userId: null });
            await set(first.id, 'test');
            await set(second.id, 'off');
            await service.disablePack(organization.id, PACK);
            expect((await packRules(organization.id)).every((r) => r.state === 'off')).toBe(true);
            // Changed while the pack is off: the later choice counts.
            await set(third.id, 'draft');

            await service.enablePack(organization.id, PACK);
            const after = new Map((await packRules(organization.id)).map((r) => [r.id, r.state]));
            expect(after.get(first.id)).toBe('test');
            expect(after.get(second.id)).toBe('off');
            expect(after.get(third.id)).toBe('draft');
            for (const rule of rest) expect(after.get(rule.id)).toBe('production');

            await service.disablePack(organization.id, PACK);
            await service.enablePack(organization.id, PACK, undefined, undefined, undefined, undefined, { startInTest: true });
            const inTest = new Map((await packRules(organization.id)).map((r) => [r.id, r.state]));
            expect(inTest.get(second.id)).toBe('off');
            for (const rule of rest) expect(inTest.get(rule.id)).toBe('test');
        });

        it('a pack switched off by an earlier version comes back in production', async () => {
            const { organization } = await createTestContext();
            await service.enablePack(organization.id, PACK);
            await service.disablePack(organization.id, PACK);
            await db.updateTable('sigma_rules').set({ state_before_pack_off: null }).where('organization_id', '=', organization.id).execute();
            await service.enablePack(organization.id, PACK);
            expect((await packRules(organization.id)).every((r) => r.enabled)).toBe(true);
        });
    });
});
