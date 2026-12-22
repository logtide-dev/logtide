/**
 * The standards in plain words, for somebody who is no lawyer. All of it is ours: the texts of ISO, SOC 2
 * and PCI DSS are copyrighted and never copied. What LogTide does is said with its limits, and nothing here
 * says that an article is met.
 */
import { COMPLIANCE_FRAMEWORKS, type ComplianceFrameworkId } from '@logtide/shared';

export interface Standard {
  /** After the name: "NIS2: security duties for ...". */
  about: string;
  /** What its parts are called, one and many. */
  noun: [string, string];
}

export const STANDARDS: Record<ComplianceFrameworkId, Standard> = {
  nis2: { about: 'security duties for essential and important entities in the EU', noun: ['article', 'articles'] },
  iso27001: { about: 'how an organization manages its information security', noun: ['control', 'controls'] },
  gdpr: { about: 'protection of personal data of people in the EU', noun: ['article', 'articles'] },
  soc2: { about: 'criteria for reports on companies that run services for others', noun: ['criterion', 'criteria'] },
  'pci-dss': { about: 'rules for whoever handles payment card data', noun: ['requirement', 'requirements'] },
};

export function isStandard(value: unknown): value is ComplianceFrameworkId {
  return COMPLIANCE_FRAMEWORKS.some((f) => f.id === value);
}

const KEY = 'logtide:compliance-standard';

/** The standard chosen last in this browser. */
export function rememberedStandard(): ComplianceFrameworkId | null {
  try {
    const stored = localStorage.getItem(KEY);
    return isStandard(stored) ? stored : null;
  } catch {
    return null;
  }
}

export function rememberStandard(id: ComplianceFrameworkId): void {
  try {
    localStorage.setItem(KEY, id);
  } catch {
    // Private windows may keep nothing: the choice lasts as long as the page.
  }
}

export interface ControlWords {
  /** What it asks, after "Asks you to". */
  asks: string;
  /** What LogTide adds, and where it stops. */
  helps: string;
}

const LOGS_ONLY = 'It sees what reaches your logs, nothing else.';

const WORDS: Record<ComplianceFrameworkId, Record<string, ControlWords>> = {
  nis2: {
    'Art. 21(2)(b)': {
      asks: 'have a way to handle security incidents.',
      helps: 'Rules look for signs of an attack in your logs and open incidents, which keep who handled them and when.',
    },
    'Art. 21(2)(e)': {
      asks: 'keep systems secure while you buy, build and maintain them, and deal with their weaknesses.',
      helps: 'Rules notice attempts to exploit a weakness. LogTide does not look for weaknesses and does not fix them.',
    },
    'Art. 21(2)(i)': {
      asks: 'control who has access to what, and look after staff security and your assets.',
      helps: 'Rules watch sign-ins, new accounts and changes of rights. LogTide does not decide who has access.',
    },
    'Reg. 2024/2690, 3.2': {
      asks: 'record events and monitor them. This regulation is for certain digital providers only.',
      helps: 'LogTide keeps your logs for the time you set, and rules read them as they arrive.',
    },
  },
  iso27001: {
    'A.5.25': {
      asks: 'look at security events and decide which ones are incidents.',
      helps: 'Rules gather suspicious events, and people decide on each incident: real, or a false positive.',
    },
    'A.5.26': {
      asks: 'respond to security incidents in an agreed way.',
      helps: 'Each incident keeps its status, who works on it and when it was closed. How you respond is up to you.',
    },
    'A.5.28': {
      asks: 'collect and keep evidence of security events.',
      helps: 'Detections and incidents keep a record of what happened, with the logs behind it while those are kept.',
    },
    'A.8.2': {
      asks: 'limit and manage accounts with special rights.',
      helps: 'Rules watch how such accounts are used and how rights change. LogTide does not grant or remove them.',
    },
    'A.8.5': {
      asks: 'have people sign in securely.',
      helps: 'Rules notice failed sign-ins, password guessing and ways around the sign-in, where your systems log them.',
    },
    'A.8.7': {
      asks: 'protect against malicious software.',
      helps: 'Rules notice traces of malicious software in your logs. LogTide is no antivirus and blocks nothing.',
    },
    'A.8.8': {
      asks: 'know the technical weaknesses of your systems and deal with them.',
      helps: 'Rules notice attempts to exploit a weakness. LogTide does not look for weaknesses and does not fix them.',
    },
    'A.8.9': {
      asks: 'keep configurations under control.',
      helps: 'Rules notice unexpected changes to configurations and system files, where your systems log them.',
    },
    'A.8.12': {
      asks: 'keep data from leaking out.',
      helps: 'Rules notice signs of data being gathered or taken out. LogTide does not stop it.',
    },
    'A.8.15': {
      asks: 'produce logs, keep them, protect them and look at them.',
      helps: 'LogTide keeps your logs for the time you set, and rules notice attempts to delete or change logs at the source.',
    },
    'A.8.16': {
      asks: 'watch systems and networks for unusual behaviour and look into it.',
      helps: `Rules read your logs as they arrive and report what looks unusual. ${LOGS_ONLY}`,
    },
    'A.8.20': {
      asks: 'keep networks and their devices secure.',
      helps: 'Rules notice scans, movement between systems and suspicious connections, where your systems log them.',
    },
  },
  gdpr: {
    'Art. 32(1)(b)': {
      asks: 'keep systems that process personal data confidential, intact, available and resilient.',
      helps: 'Rules notice attacks on them. LogTide does not know which of your systems process personal data.',
    },
    'Art. 33(1)': {
      asks: 'report a personal data breach to the authority within 72 hours of learning of it, unless it is unlikely to be a risk for people.',
      helps: 'Rules help you learn of a possible breach early. Whether it is one, and reporting it, is up to you.',
    },
  },
  soc2: {
    'CC6.1': {
      asks: 'protect information with controls on who can access it.',
      helps: 'Rules watch sign-ins and attempts to get around them. LogTide does not control access.',
    },
    'CC6.3': {
      asks: 'give and remove access according to roles and duties.',
      helps: 'Rules notice changes of roles and rights, where your systems log them.',
    },
    'CC6.6': {
      asks: 'protect systems against threats from outside.',
      helps: 'Rules notice scans, attacks and suspicious connections. LogTide does not block them.',
    },
    'CC6.7': {
      asks: 'limit and protect the movement of information.',
      helps: 'Rules notice signs of data being gathered or taken out. LogTide does not stop it.',
    },
    'CC6.8': {
      asks: 'prevent or detect software that should not be there.',
      helps: 'Rules notice traces of malicious software and changes to system files. LogTide is no antivirus.',
    },
    'CC7.2': {
      asks: 'watch systems for anomalies that may be security events.',
      helps: `Rules read your logs as they arrive and report what looks suspicious. ${LOGS_ONLY}`,
    },
    'CC7.3': {
      asks: 'evaluate security events and decide whether they are incidents.',
      helps: 'Rules gather suspicious events, and people decide on each incident: real, or a false positive.',
    },
    'CC7.4': {
      asks: 'respond to security incidents in a defined way.',
      helps: 'Each incident keeps its status, who works on it and when it was closed. How you respond is up to you.',
    },
    'A1.2': {
      asks: 'have backups and the means to recover.',
      helps: 'Rules notice attacks on backups and recovery. LogTide does not make or test backups of your systems.',
    },
  },
  'pci-dss': {
    '5.3.4': {
      asks: 'have the logs of your anti-malware on, and keep them.',
      helps: 'If your anti-malware sends its logs, LogTide keeps them and rules read them. It does not produce them.',
    },
    '10.2.1.2': {
      asks: 'log everything done with administrative access.',
      helps: 'Rules watch the use of special rights in the logs you send. Your systems have to log it first.',
    },
    '10.2.1.4': {
      asks: 'log every failed attempt to get access.',
      helps: 'Rules notice failed sign-ins in the logs you send. Your systems have to log them first.',
    },
    '10.2.1.5': {
      asks: 'log every change to accounts and credentials.',
      helps: 'Rules notice new accounts and changes of rights in the logs you send.',
    },
    '10.2.1.6': {
      asks: 'log when audit logs are started, stopped or paused.',
      helps: 'Rules notice attempts to stop or clear logs, where your systems log them.',
    },
    '10.3.4': {
      asks: 'check that logs are not changed without an alert.',
      helps: 'Rules notice attempts to tamper with logs at the source. This is not an integrity check of the log files.',
    },
    '10.4.1': {
      asks: 'review security events and important logs at least once a day.',
      helps: 'Rules read the logs as they arrive. They do not show that a person reviewed them.',
    },
    '10.7.2': {
      asks: 'notice quickly when a security control fails, and respond.',
      helps: 'Rules notice when protections or logs are switched off, where your systems log it.',
    },
    '11.5.2': {
      asks: 'have a way to detect unexpected changes to critical files.',
      helps: 'Rules notice signs of changed system files in the logs you send. LogTide does not compare the files.',
    },
    '12.10.5': {
      asks: 'respond to alerts from your security monitoring.',
      helps: 'Detections open incidents and alert people, and each incident keeps what was done and when.',
    },
  },
};

const UNKNOWN: ControlWords = {
  asks: '',
  helps: `Rules tagged for it read your logs, and what they find is kept. ${LOGS_ONLY}`,
};

/** A control the server knows and this page does not yet still says how rules help. */
export const controlWords = (framework: ComplianceFrameworkId, control: string): ControlWords =>
  WORDS[framework][control] ?? UNKNOWN;
