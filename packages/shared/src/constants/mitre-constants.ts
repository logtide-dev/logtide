export const MITRE_TACTICS = {
  reconnaissance: {
    id: 'TA0043',
    name: 'Reconnaissance',
    description: 'Gathering information to plan future adversary operations',
  },
  resource_development: {
    id: 'TA0042',
    name: 'Resource Development',
    description: 'Establishing resources to support operations',
  },
  initial_access: {
    id: 'TA0001',
    name: 'Initial Access',
    description: 'Trying to get into your network',
  },
  execution: {
    id: 'TA0002',
    name: 'Execution',
    description: 'Trying to run malicious code',
  },
  persistence: {
    id: 'TA0003',
    name: 'Persistence',
    description: 'Trying to maintain their foothold',
  },
  privilege_escalation: {
    id: 'TA0004',
    name: 'Privilege Escalation',
    description: 'Trying to gain higher-level permissions',
  },
  stealth: {
    id: 'TA0005',
    name: 'Stealth',
    description: 'Trying to hide what they are doing',
  },
  defense_impairment: {
    id: 'TA0112',
    name: 'Defense Impairment',
    description: 'Trying to break your defenses',
  },
  credential_access: {
    id: 'TA0006',
    name: 'Credential Access',
    description: 'Trying to steal account credentials',
  },
  discovery: {
    id: 'TA0007',
    name: 'Discovery',
    description: 'Trying to figure out your environment',
  },
  lateral_movement: {
    id: 'TA0008',
    name: 'Lateral Movement',
    description: 'Trying to move through your environment',
  },
  collection: {
    id: 'TA0009',
    name: 'Collection',
    description: 'Gathering data of interest to their goal',
  },
  command_and_control: {
    id: 'TA0011',
    name: 'Command and Control',
    description: 'Communicating with compromised systems',
  },
  exfiltration: {
    id: 'TA0010',
    name: 'Exfiltration',
    description: 'Trying to steal data',
  },
  impact: {
    id: 'TA0040',
    name: 'Impact',
    description: 'Trying to manipulate, interrupt, or destroy systems',
  },
} as const;

export type MitreTacticId = keyof typeof MITRE_TACTICS;
export type MitreTactic = (typeof MITRE_TACTICS)[MitreTacticId];

export const MITRE_TACTIC_IDS: Record<string, string> = {
  TA0043: 'Reconnaissance',
  TA0042: 'Resource Development',
  TA0001: 'Initial Access',
  TA0002: 'Execution',
  TA0003: 'Persistence',
  TA0004: 'Privilege Escalation',
  TA0005: 'Stealth',
  TA0112: 'Defense Impairment',
  TA0006: 'Credential Access',
  TA0007: 'Discovery',
  TA0008: 'Lateral Movement',
  TA0009: 'Collection',
  TA0011: 'Command and Control',
  TA0010: 'Exfiltration',
  TA0040: 'Impact',
};
