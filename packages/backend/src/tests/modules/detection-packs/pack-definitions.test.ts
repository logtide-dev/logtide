import { describe, it, expect } from 'vitest';
import { DETECTION_PACKS, getPackById, getPackIds } from '../../../modules/detection-packs/pack-definitions.js';

describe('Detection Pack Definitions', () => {
    describe('DETECTION_PACKS', () => {
        it('should contain expected packs', () => {
            expect(DETECTION_PACKS.length).toBeGreaterThan(0);

            const packIds = DETECTION_PACKS.map((p) => p.id);
            expect(packIds).toContain('startup-reliability');
            expect(packIds).toContain('auth-security');
            expect(packIds).toContain('database-health');
            expect(packIds).toContain('payment-billing');
            expect(packIds).toContain('antivirus-malware');
            expect(packIds).toContain('rootkit-detection');
            expect(packIds).toContain('file-integrity');
            expect(packIds).toContain('hardware-health');
        });

        it('should have valid structure for all packs', () => {
            for (const pack of DETECTION_PACKS) {
                // Required fields
                expect(pack.id).toBeDefined();
                expect(typeof pack.id).toBe('string');
                expect(pack.name).toBeDefined();
                expect(typeof pack.name).toBe('string');
                expect(pack.description).toBeDefined();
                expect(typeof pack.description).toBe('string');
                expect(pack.category).toBeDefined();
                expect(['reliability', 'security', 'database', 'business', 'hardware']).toContain(pack.category);
                expect(pack.icon).toBeDefined();
                expect(pack.rules).toBeDefined();
                expect(Array.isArray(pack.rules)).toBe(true);
                expect(pack.rules.length).toBeGreaterThan(0);
            }
        });

        it('should have valid rules in each pack', () => {
            for (const pack of DETECTION_PACKS) {
                for (const rule of pack.rules) {
                    // Required fields for Sigma rules
                    expect(rule.id).toBeDefined();
                    expect(typeof rule.id).toBe('string');
                    expect(rule.name).toBeDefined();
                    expect(typeof rule.name).toBe('string');
                    expect(rule.description).toBeDefined();
                    expect(rule.logsource).toBeDefined();
                    expect(rule.detection).toBeDefined();
                    expect(rule.detection.condition).toBeDefined();
                    expect(rule.level).toBeDefined();
                    expect(['informational', 'low', 'medium', 'high', 'critical']).toContain(rule.level);
                    expect(rule.status).toBeDefined();
                    expect(['experimental', 'test', 'stable', 'deprecated', 'unsupported']).toContain(rule.status);
                }
            }
        });

        it('should have unique rule IDs within each pack', () => {
            for (const pack of DETECTION_PACKS) {
                const ruleIds = pack.rules.map((r) => r.id);
                const uniqueIds = new Set(ruleIds);
                expect(ruleIds.length).toBe(uniqueIds.size);
            }
        });

        it('should have unique pack IDs', () => {
            const packIds = DETECTION_PACKS.map((p) => p.id);
            const uniqueIds = new Set(packIds);
            expect(packIds.length).toBe(uniqueIds.size);
        });
    });

    describe('getPackById', () => {
        it('should return pack for valid ID', () => {
            const pack = getPackById('startup-reliability');

            expect(pack).toBeDefined();
            expect(pack?.id).toBe('startup-reliability');
            expect(pack?.name).toBe('Startup Reliability Pack');
        });

        it('should return undefined for invalid ID', () => {
            const pack = getPackById('non-existent-pack');

            expect(pack).toBeUndefined();
        });

        it('should return correct pack for each known ID', () => {
            const expectedPacks = [
                { id: 'startup-reliability', name: 'Startup Reliability Pack' },
                { id: 'auth-security', name: 'Auth & Security Pack' },
                { id: 'database-health', name: 'Database Health Pack' },
                { id: 'payment-billing', name: 'Payment & Billing Pack' },
            ];

            for (const expected of expectedPacks) {
                const pack = getPackById(expected.id);
                expect(pack).toBeDefined();
                expect(pack?.name).toBe(expected.name);
            }
        });

        it('should return correct pack for host security packs', () => {
            const hostPacks = [
                { id: 'antivirus-malware', name: 'Antivirus & Malware Pack' },
                { id: 'rootkit-detection', name: 'Rootkit Detection Pack' },
                { id: 'file-integrity', name: 'File Integrity Monitoring Pack' },
            ];

            for (const expected of hostPacks) {
                const pack = getPackById(expected.id);
                expect(pack).toBeDefined();
                expect(pack?.name).toBe(expected.name);
            }
        });

        it('should return undefined for empty string', () => {
            const pack = getPackById('');
            expect(pack).toBeUndefined();
        });
    });

    describe('getPackIds', () => {
        it('should return all pack IDs', () => {
            const ids = getPackIds();

            expect(ids).toBeDefined();
            expect(Array.isArray(ids)).toBe(true);
            expect(ids.length).toBe(DETECTION_PACKS.length);
        });

        it('should contain expected IDs', () => {
            const ids = getPackIds();

            expect(ids).toContain('startup-reliability');
            expect(ids).toContain('auth-security');
            expect(ids).toContain('database-health');
            expect(ids).toContain('payment-billing');
            expect(ids).toContain('antivirus-malware');
            expect(ids).toContain('rootkit-detection');
            expect(ids).toContain('file-integrity');
        });

        it('should return unique IDs', () => {
            const ids = getPackIds();
            const uniqueIds = new Set(ids);

            expect(ids.length).toBe(uniqueIds.size);
        });
    });

    describe('Startup Reliability Pack', () => {
        it('should have expected rules', () => {
            const pack = getPackById('startup-reliability');
            expect(pack).toBeDefined();

            const ruleIds = pack!.rules.map((r) => r.id);
            expect(ruleIds).toContain('high-error-rate');
            expect(ruleIds).toContain('critical-errors');
            expect(ruleIds).toContain('oom-crashes');
            expect(ruleIds).toContain('unhandled-exceptions');
            expect(ruleIds).toContain('service-crash');
        });

        it('should have correct detection patterns for OOM', () => {
            const pack = getPackById('startup-reliability');
            const oomRule = pack!.rules.find((r) => r.id === 'oom-crashes');

            expect(oomRule).toBeDefined();
            expect(oomRule?.level).toBe('critical');
            expect(oomRule?.detection.selection['message|contains']).toBeDefined();
            expect(oomRule?.detection.selection['message|contains']).toContain('out of memory');
            expect(oomRule?.detection.selection['message|contains']).toContain('OutOfMemory');
        });
    });

    describe('Auth Security Pack', () => {
        it('should have expected rules', () => {
            const pack = getPackById('auth-security');
            expect(pack).toBeDefined();

            const ruleIds = pack!.rules.map((r) => r.id);
            expect(ruleIds).toContain('failed-login-attempts');
            expect(ruleIds).toContain('brute-force-detection');
            expect(ruleIds).toContain('suspicious-user-agent');
            expect(ruleIds).toContain('privilege-escalation');
            expect(ruleIds).toContain('session-hijacking');
            const level = (id: string) => pack!.rules.find((r) => r.id === id)?.level;
            // These match common words, so they never count as high on their own
            expect(['brute-force-detection', 'privilege-escalation', 'session-hijacking'].map(level)).toEqual([
                'medium',
                'medium',
                'medium',
            ]);
        });

        it('should have MITRE ATT&CK tags', () => {
            const pack = getPackById('auth-security');
            const bruteForceRule = pack!.rules.find((r) => r.id === 'brute-force-detection');

            expect(bruteForceRule?.tags).toBeDefined();
            expect(bruteForceRule?.tags).toContain('attack.credential_access');
            expect(bruteForceRule?.tags?.some((t) => t.match(/attack\.t\d+/))).toBe(true);
        });
    });

    describe('Database Health Pack', () => {
        it('should have expected rules', () => {
            const pack = getPackById('database-health');
            expect(pack).toBeDefined();

            const ruleIds = pack!.rules.map((r) => r.id);
            expect(ruleIds).toContain('slow-query-detection');
            expect(ruleIds).toContain('connection-pool-exhaustion');
            expect(ruleIds).toContain('deadlock-detection');
            expect(ruleIds).toContain('replication-issues');
            expect(ruleIds).toContain('sql-injection-attempt');
        });

        it('should have critical level for SQL injection', () => {
            const pack = getPackById('database-health');
            const sqlInjectionRule = pack!.rules.find((r) => r.id === 'sql-injection-attempt');

            expect(sqlInjectionRule?.level).toBe('critical');
        });
    });

    describe('Payment Billing Pack', () => {
        it('should have expected rules', () => {
            const pack = getPackById('payment-billing');
            expect(pack).toBeDefined();

            const ruleIds = pack!.rules.map((r) => r.id);
            expect(ruleIds).toContain('payment-failure');
            expect(ruleIds).toContain('webhook-failure');
            expect(ruleIds).toContain('fraud-indicators');
            expect(ruleIds).toContain('chargeback-refund');
            expect(ruleIds).toContain('payment-gateway-error');
        });

        it('should have critical level for fraud detection', () => {
            const pack = getPackById('payment-billing');
            const fraudRule = pack!.rules.find((r) => r.id === 'fraud-indicators');

            expect(fraudRule?.level).toBe('critical');
        });
    });

    describe('Antivirus & Malware Pack', () => {
        it('should have expected rules', () => {
            const pack = getPackById('antivirus-malware');
            expect(pack).toBeDefined();

            const ruleIds = pack!.rules.map((r) => r.id);
            expect(ruleIds).toContain('malware-detected');
            expect(ruleIds).toContain('av-scan-failure');
            expect(ruleIds).toContain('webshell-detected');
            expect(ruleIds).toContain('av-signatures-outdated');
            expect(ruleIds).toContain('quarantine-failure');
        });

        it('should have critical level for malware detection', () => {
            const pack = getPackById('antivirus-malware');
            const malwareRule = pack!.rules.find((r) => r.id === 'malware-detected');

            expect(malwareRule?.level).toBe('critical');
            expect(malwareRule?.tags).toContain('attack.execution');
        });

        it('should use compound condition for webshell detection', () => {
            const pack = getPackById('antivirus-malware');
            const webshellRule = pack!.rules.find((r) => r.id === 'webshell-detected');

            expect(webshellRule?.detection.condition).toBe('selection_malware and selection_path');
            expect(webshellRule?.level).toBe('critical');
        });

        it('should be in security category', () => {
            const pack = getPackById('antivirus-malware');
            expect(pack?.category).toBe('security');
        });
    });

    describe('Rootkit Detection Pack', () => {
        it('should have expected rules', () => {
            const pack = getPackById('rootkit-detection');
            expect(pack).toBeDefined();

            const ruleIds = pack!.rules.map((r) => r.id);
            expect(ruleIds).toContain('rootkit-found');
            expect(ruleIds).toContain('hidden-process');
            expect(ruleIds).toContain('system-binary-modified');
            expect(ruleIds).toContain('suspicious-kernel-module');
            expect(ruleIds).toContain('promiscuous-interface');
        });

        it('should have critical level for rootkit detection', () => {
            const pack = getPackById('rootkit-detection');
            const rootkitRule = pack!.rules.find((r) => r.id === 'rootkit-found');

            expect(rootkitRule?.level).toBe('critical');
            expect(rootkitRule?.tags).toContain('attack.t1014');
        });

        it('should have MITRE tags for all rules', () => {
            const pack = getPackById('rootkit-detection');

            for (const rule of pack!.rules) {
                expect(rule.tags).toBeDefined();
                expect(rule.tags!.length).toBeGreaterThan(0);
                expect(rule.tags!.some((t) => t.match(/attack\.t\d+/))).toBe(true);
            }
        });

        it('should be in security category', () => {
            const pack = getPackById('rootkit-detection');
            expect(pack?.category).toBe('security');
        });
    });

    describe('File Integrity Monitoring Pack', () => {
        it('should have expected rules', () => {
            const pack = getPackById('file-integrity');
            expect(pack).toBeDefined();

            const ruleIds = pack!.rules.map((r) => r.id);
            expect(ruleIds).toContain('critical-file-modified');
            expect(ruleIds).toContain('ssh-config-changed');
            expect(ruleIds).toContain('web-files-modified');
            expect(ruleIds).toContain('cron-modified');
            expect(ruleIds).toContain('mass-file-changes');
        });

        it('should have critical level for mass file changes', () => {
            const pack = getPackById('file-integrity');
            const massRule = pack!.rules.find((r) => r.id === 'mass-file-changes');

            expect(massRule?.level).toBe('critical');
            expect(massRule?.tags).toContain('attack.t1486');
        });

        it('should use compound conditions for path-specific rules', () => {
            const pack = getPackById('file-integrity');
            const sshRule = pack!.rules.find((r) => r.id === 'ssh-config-changed');
            const criticalRule = pack!.rules.find((r) => r.id === 'critical-file-modified');

            expect(sshRule?.detection.condition).toContain('and');
            expect(criticalRule?.detection.condition).toContain('and');
        });

        it('should be in security category', () => {
            const pack = getPackById('file-integrity');
            expect(pack?.category).toBe('security');
        });
    });
});
