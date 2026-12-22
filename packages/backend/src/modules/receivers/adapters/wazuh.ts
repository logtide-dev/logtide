import type { LogInput, LogLevel } from '@logtide/shared';
import { receivedTime, type AdapterReceiverInfo } from './types.js';

export type WazuhSeverity = 'informational' | 'low' | 'medium' | 'high' | 'critical';

/**
 * One alert seen as a detection of an external rule. `externalRuleId`, `title`,
 * `severity` and the MITRE lists are what a row of external_rules holds.
 */
export interface WazuhDetection {
  externalRuleId: string;
  title: string;
  severity: WazuhSeverity;
  mitreTactics: string[] | null;
  mitreTechniques: string[] | null;
  user: string | null;
  sourceIp: string | null;
  host: string | null;
  occurredAt: string;
  /** The log of the same result this detection is about. */
  logIndex: number;
  /**
   * File integrity monitoring: a package update changes files on every machine.
   * Below high these count towards an incident and join one, but alone open none.
   */
  fileIntegrity: boolean;
}

/**
 * What makes one alert that alert, however often it is posted: the integration
 * retries after a timeout or a 5xx. Null when the alert does not say.
 */
export function wazuhIdentity(payload: Record<string, unknown>): string | null {
  const { id, timestamp } = payload;
  if (typeof id !== 'string' || !id || typeof timestamp !== 'string' || !timestamp) return null;
  const manager = record(payload.manager).name;
  return JSON.stringify([typeof manager === 'string' ? manager : '', id, timestamp]);
}

export type WazuhResult =
  | { kind: 'logs'; logs: LogInput[]; detections: WazuhDetection[] }
  | { kind: 'skipped'; reason: string };

export const WAZUH_DEFAULT_MIN_LEVEL = 7;

const MAX_TITLE = 500;
const MAX_NAME = 256;
const MAX_TEXT = 16_384;
const MAX_ITEMS = 100;
const MAX_DEPTH = 8;

export function wazuhSeverity(level: number): WazuhSeverity {
  if (level >= 15) return 'critical';
  if (level >= 12) return 'high';
  if (level >= 7) return 'medium';
  if (level >= 4) return 'low';
  return 'informational';
}

const LOG_LEVEL: Record<WazuhSeverity, LogLevel> = {
  informational: 'info',
  low: 'info',
  medium: 'warn',
  high: 'error',
  critical: 'critical',
};

type Fields = Record<string, unknown>;

function record(value: unknown): Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
}

/** Postgres stores neither NUL nor half of a surrogate pair. */
function clean(text: string, max: number): string {
  return text.slice(0, max).replaceAll('\0', '').replace(/\p{Surrogate}/gu, '\ufffd');
}

function text(value: unknown, max = MAX_NAME): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const out = clean(value, max).trim();
  return out === '' || out === '-' ? undefined : out;
}

/** A copy of what the sender wrote, bounded in depth, length and size of lists. */
function bounded(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return clean(value, MAX_TEXT);
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_DEPTH) return undefined;
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((item) => bounded(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, MAX_ITEMS)
      .filter(([key]) => key !== '__proto__')
      .map(([key, item]): [string, unknown] => [clean(key, MAX_NAME), bounded(item, depth + 1)])
  );
}

function compact(fields: Fields): Fields {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

/** "Credential Access" is "credential-access" here, as in the Sigma tags. */
function names(value: unknown, form: (item: string) => string): string[] | null {
  if (!Array.isArray(value)) return null;
  const out = new Set<string>();
  for (const item of value.slice(0, MAX_ITEMS)) {
    const name = typeof item === 'string' ? text(item, 100) : undefined;
    if (name) out.add(form(name));
  }
  return out.size > 0 ? [...out] : null;
}

/** Wazuh writes "+0000", which not every date parser takes. */
function alertTime(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 40) return undefined;
  const date = new Date(value.replace(/([+-]\d\d)(\d\d)$/, '$1:$2'));
  const year = date.getUTCFullYear();
  return year >= 2000 && year < 2100 ? date.toISOString() : undefined;
}

function levelOf(value: unknown): number | undefined {
  const level = typeof value === 'string' && /^\d{1,2}$/.test(value) ? Number(value) : value;
  return typeof level === 'number' && Number.isInteger(level) && level >= 0 && level <= 99 ? level : undefined;
}

/** Windows event fields under the names Sigma rules use: Wazuh only lowers the first letter. */
function windowsFields(win: Fields): Fields {
  const system = record(win.system);
  const event = Object.entries(record(win.eventdata))
    .slice(0, MAX_ITEMS)
    .map(([key, value]): [string, string | undefined] => [
      clean(key.charAt(0).toUpperCase() + key.slice(1), MAX_NAME),
      text(value, MAX_TEXT),
    ]);
  return compact({
    ...Object.fromEntries(event.filter(([key]) => key !== '__proto__')),
    EventID: text(system.eventID),
    Channel: text(system.channel),
    Provider_Name: text(system.providerName),
    Computer: text(system.computer),
  });
}

/** Web access log fields, W3C names as the Sigma webserver category has them. */
function webFields(decoder: unknown, data: Fields, sourceIp: string | undefined): Fields {
  const url = text(data.url, MAX_TEXT);
  if (!url || !text(decoder)?.startsWith('web-')) return {};
  const query = url.indexOf('?');
  return compact({
    'c-ip': sourceIp,
    'cs-method': text(data.protocol),
    'sc-status': text(data.id),
    'cs-uri': url,
    'cs-uri-stem': query < 0 ? url : url.slice(0, query),
    'cs-uri-query': query < 0 ? undefined : url.slice(query + 1),
  });
}

/**
 * Wazuh 4.x adapter (S9): the JSON alert the integration script posts. Every
 * alert is a log; from `minLevel` up (7 unless the receiver says otherwise) it
 * is also a detection. The integration has its own <level>, which decides what
 * is sent at all.
 */
export const wazuhAdapter = (
  payload: Record<string, unknown>,
  receiver: AdapterReceiverInfo,
  options: { minLevel?: number } = {}
): WazuhResult => {
  const rule = record(payload.rule);
  const ruleId = text(rule.id);
  const level = levelOf(rule.level);
  if (!ruleId || level === undefined) {
    return { kind: 'skipped', reason: 'not a wazuh alert: rule.id and rule.level are required' };
  }

  const agent = record(payload.agent);
  const data = record(payload.data);
  const win = record(data.win);
  const eventdata = record(win.eventdata);
  const syscheck = record(payload.syscheck);
  const predecoder = record(payload.predecoder);
  const mitre = record(rule.mitre);

  const windows = windowsFields(win);
  const sourceIp =
    text(data.srcip) ?? text(data.src_ip) ?? text(eventdata.ipAddress) ?? text(record(data.aws).sourceIPAddress);
  // srcuser is who acted (sudo, a login with an unknown name); in a login dstuser is the account.
  // The owner of a changed file is not who changed it.
  const user = (
    text(data.srcuser) ??
    text(data.dstuser) ??
    text(eventdata.targetUserName) ??
    text(eventdata.subjectUserName) ??
    text(record(record(syscheck.audit).login_user).name)
  )?.replace(/\(uid=\d+\)$/, '');
  // Agent 000 is the manager: a line it took by syslog names the machine it is from.
  const host =
    text(record(win.system).computer) ??
    (agent.id === '000' ? text(predecoder.hostname) : undefined) ??
    text(agent.name) ??
    text(record(payload.manager).name);

  const severity = wazuhSeverity(level);
  const described = text(rule.description, MAX_TITLE + 1) ?? `Wazuh rule ${ruleId}`;
  // The mark says that something is missing, also to what hides names on the way out.
  const title = described.length > MAX_TITLE ? `${clean(described, MAX_TITLE - 3)}...` : described;
  const time = alertTime(payload.timestamp) ?? receivedTime(receiver);
  const mitreTactics = names(mitre.tactic, (name) => name.toLowerCase().replace(/\s+/g, '-'));
  const mitreTechniques = names(mitre.id, (name) => name.toUpperCase());

  const log: LogInput = {
    time,
    service: (receiver.fieldMapping?.defaults?.service ?? 'wazuh').slice(0, 100),
    level: LOG_LEVEL[severity],
    message: text(rule.description, 1000) ?? title,
    metadata: {
      ...windows,
      ...webFields(record(payload.decoder).name, data, sourceIp),
      ...compact({
        User: user,
        SourceIp: sourceIp,
        SourcePort: text(data.srcport),
        DestinationIp: text(data.dstip),
        DestinationPort: text(data.dstport),
        TargetFilename: text(syscheck.path, MAX_TEXT),
        hostname: host,
      }),
      receiver: { id: receiver.id, name: receiver.name, adapter: 'wazuh' },
      wazuh: bounded(
        compact({
          id: payload.id,
          rule: compact({
            id: ruleId,
            level,
            groups: rule.groups,
            firedtimes: rule.firedtimes,
            mitre: rule.mitre,
          }),
          agent: payload.agent,
          manager: record(payload.manager).name,
          decoder: record(payload.decoder).name,
          location: payload.location,
          data: payload.data,
          syscheck: payload.syscheck,
          full_log: payload.full_log,
          previous_output: payload.previous_output,
        })
      ),
    },
  };

  const minLevel = Number.isFinite(options.minLevel) ? options.minLevel! : WAZUH_DEFAULT_MIN_LEVEL;
  // Configuration assessment (SCA) results stay logs: the first scan of one
  // agent sends over a hundred of them at level 7.
  const assessment = data.sca !== undefined || (Array.isArray(rule.groups) && rule.groups.includes('sca'));
  const detections: WazuhDetection[] =
    level < minLevel || assessment
      ? []
      : [
          {
            externalRuleId: ruleId,
            title,
            severity,
            mitreTactics,
            mitreTechniques,
            user: user ?? null,
            sourceIp: sourceIp ?? null,
            host: host ?? null,
            occurredAt: time,
            logIndex: 0,
            fileIntegrity: Array.isArray(rule.groups) && rule.groups.includes('syscheck'),
          },
        ];
  return { kind: 'logs', logs: [log], detections };
};
