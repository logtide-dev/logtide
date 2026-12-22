/** Sigma log sources in words for people who do not know Sigma. */
export interface LogsourceParts {
  product?: unknown;
  category?: unknown;
  service?: unknown;
}

const CATEGORIES: Record<string, string> = {
  webserver: 'web server logs',
  proxy: 'proxy logs',
  process_creation: 'process start events',
  network_connection: 'network connection events',
  file_event: 'file change events',
  database: 'database logs',
  application: 'application logs',
  firewall: 'firewall logs',
  dns: 'DNS logs',
  antivirus: 'antivirus logs',
};

const NAMES: Record<string, string> = {
  nginx: 'nginx',
  apache: 'Apache',
  sshd: 'SSH server (sshd)',
  auditd: 'Linux audit (auditd)',
  sysmon: 'Sysmon',
  cloudtrail: 'AWS CloudTrail',
  linux: 'Linux',
  windows: 'Windows',
  macos: 'macOS',
  aws: 'AWS',
  azure: 'Azure',
  gcp: 'Google Cloud',
  sql: 'SQL',
};

function word(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function name(value: string): string {
  return NAMES[value] ?? value.replace(/[_-]+/g, ' ');
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "Linux: SSH server (sshd)", "Web server logs". */
export function describeLogsource(parts: LogsourceParts): string {
  const product = word(parts.product);
  const category = word(parts.category);
  const service = word(parts.service);
  const what = [
    service ? name(service) : '',
    category ? (CATEGORIES[category] ?? `${name(category)} logs`) : '',
  ]
    .filter(Boolean)
    .join(', ');
  if (product && what) return capital(`${name(product)}: ${what}`);
  if (product) return capital(`${name(product)} logs`);
  return what ? capital(what) : 'Any logs';
}
