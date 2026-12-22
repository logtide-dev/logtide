/**
 * Which controls security monitoring contributes to, and which detection rules
 * to propose for each, from their ATT&CK techniques. Descriptions are our own:
 * the texts of ISO, SOC 2 and PCI DSS are copyrighted and never copied here.
 */

import { attackTechnique, type ComplianceFrameworkId } from '@logtide/shared';

/** What a rule watches, taken from its techniques. */
export type Theme =
  | 'monitoring'
  | 'incident'
  | 'authentication'
  | 'privileged'
  | 'malware'
  | 'vulnerability'
  | 'network'
  | 'data'
  | 'availability'
  | 'logging'
  | 'integrity';

/** Tactics that say what a rule watches, whatever the technique. */
const TACTIC_THEMES: Record<string, Theme> = {
  'credential-access': 'authentication',
  'privilege-escalation': 'privileged',
  'lateral-movement': 'network',
  'command-and-control': 'network',
  collection: 'data',
  exfiltration: 'data',
  'defense-impairment': 'logging',
};

/** Techniques (with their sub-techniques) that say more than their tactic. */
const TECHNIQUE_THEMES: Record<Exclude<Theme, 'monitoring' | 'incident' | 'data'>, string[]> = {
  authentication: ['T1078', 'T1110'],
  privileged: ['T1098', 'T1136'],
  malware: ['T1014', 'T1204', 'T1486', 'T1505.003'],
  vulnerability: ['T1068', 'T1190', 'T1203', 'T1210'],
  network: ['T1040', 'T1046', 'T1498'],
  availability: ['T1485', 'T1486', 'T1489', 'T1490', 'T1498', 'T1499', 'T1529'],
  logging: ['T1070', 'T1685'],
  integrity: ['T1505.003', 'T1543', 'T1547', 'T1554', 'T1565'],
};

/** The themes of a rule; none when it names no technique ATT&CK knows. */
export function themesOf(techniques: readonly string[]): Set<Theme> {
  const themes = new Set<Theme>();
  for (const raw of techniques) {
    const technique = attackTechnique(raw);
    if (!technique) continue;
    themes.add('monitoring').add('incident');
    for (const tactic of technique.tactics) {
      if (TACTIC_THEMES[tactic]) themes.add(TACTIC_THEMES[tactic]);
    }
    for (const [theme, ids] of Object.entries(TECHNIQUE_THEMES)) {
      if (ids.includes(technique.id) || (technique.parentId && ids.includes(technique.parentId))) {
        themes.add(theme as Theme);
      }
    }
  }
  return themes;
}

export interface ControlMapping {
  id: string;
  description: string;
  themes: Theme[];
}

const control = (id: string, description: string, ...themes: Theme[]): ControlMapping => ({
  id,
  description,
  themes,
});

export const CONTROLS: Record<ComplianceFrameworkId, ControlMapping[]> = {
  nis2: [
    control('Art. 21(2)(b)', 'Notice security incidents and handle them', 'incident'),
    control('Art. 21(2)(c)', 'Notice what threatens backups, recovery and service continuity', 'availability'),
    control('Art. 21(2)(e)', 'Notice attempts to exploit weaknesses of systems', 'vulnerability'),
    control('Art. 21(2)(g)', 'Keep watch for malicious software as part of basic hygiene', 'malware'),
    control('Art. 21(2)(i)', 'Watch how accounts and access rights are used', 'authentication', 'privileged'),
    control('Reg. 2024/2690, 3.2', 'Record events and monitor them (digital providers)', 'monitoring', 'logging'),
  ],
  iso27001: [
    control('A.5.25', 'Assess security events and decide which are incidents', 'incident'),
    control('A.5.26', 'Respond to security incidents', 'incident'),
    control('A.5.28', 'Keep evidence of what happened', 'incident'),
    control('A.8.2', 'Watch the use of privileged accounts', 'privileged'),
    control('A.8.5', 'Watch sign-ins and attempts to get around them', 'authentication'),
    control('A.8.7', 'Detect malicious software', 'malware'),
    control('A.8.8', 'Notice exploitation of technical weaknesses', 'vulnerability'),
    control('A.8.9', 'Notice unexpected changes to configurations and system files', 'integrity'),
    control('A.8.12', 'Notice data being gathered or taken out', 'data'),
    control('A.8.15', 'Keep logs and protect them from tampering', 'logging', 'monitoring'),
    control('A.8.16', 'Monitor systems and networks for unusual behaviour', 'monitoring'),
    control('A.8.20', 'Watch the network for misuse', 'network'),
  ],
  gdpr: [
    control(
      'Art. 32(1)(b)',
      'Help keep systems that process personal data confidential, intact and available',
      'authentication',
      'data',
      'integrity',
      'availability'
    ),
    control('Art. 33(1)', 'Learn of a possible personal data breach in time to notify it', 'data', 'incident'),
    control('Art. 33(5)', 'Keep a record of breaches and of what was done', 'incident'),
  ],
  soc2: [
    control('CC6.1', 'Watch logical access to systems', 'authentication'),
    control('CC6.3', 'Watch changes of roles and privileges', 'privileged'),
    control('CC6.6', 'Watch for threats from outside the system boundary', 'network', 'vulnerability'),
    control('CC6.7', 'Watch movements of information', 'data'),
    control('CC6.8', 'Detect unauthorized or malicious software', 'malware', 'integrity'),
    control('CC7.2', 'Monitor components for anomalies that may be security events', 'monitoring'),
    control('CC7.3', 'Evaluate security events', 'incident'),
    control('CC7.4', 'Respond to security incidents', 'incident'),
    control('A1.2', 'Watch what threatens backups and recovery', 'availability'),
  ],
  'pci-dss': [
    control('5.3.4', 'Record and keep what anti-malware reports', 'malware'),
    control('10.2.1.2', 'Record what administrators do', 'privileged'),
    control('10.2.1.4', 'Record failed access attempts', 'authentication'),
    control('10.2.1.5', 'Record changes to accounts and credentials', 'privileged'),
    control('10.2.1.6', 'Record when audit logging is started, stopped or paused', 'logging'),
    control('10.3.4', 'Notice tampering with logs', 'logging'),
    control('10.4.1', 'Review security events and logs', 'monitoring'),
    control('10.7.2', 'Notice failures of security controls and respond', 'logging'),
    control('11.5.1', 'Watch the network for intrusions and alert people', 'network'),
    control('11.5.2', 'Notice unexpected changes to critical files', 'integrity'),
    control('12.10.5', 'Respond to alerts from security monitoring', 'incident'),
  ],
};

export function findControl(framework: ComplianceFrameworkId, id: string): ControlMapping | undefined {
  return CONTROLS[framework].find((c) => c.id === id);
}

/** The controls a rule with these techniques is proposed for. */
export function proposedControls(framework: ComplianceFrameworkId, techniques: readonly string[]): string[] {
  const themes = themesOf(techniques);
  return CONTROLS[framework].filter((c) => c.themes.some((t) => themes.has(t))).map((c) => c.id);
}
