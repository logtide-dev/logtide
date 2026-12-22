import { storableText } from '../../log-pipeline/field-values.js';
import type { LogEntry } from '../../sigma/detection-engine.js';
import {
  addressKind,
  addressMatcher,
  addressesInText,
  isHashedValue,
  parseAddress,
  type AddressMatcher,
} from './address.js';

export interface DetectionEntity {
  type: 'ip' | 'user' | 'host' | 'service';
  value: string;
  isPublicIp: boolean;
}

export interface EntityContext {
  /** Proxy and NAT addresses or ranges of the organization; they identify nobody. */
  proxies: string[];
  /** Other names of a field, for the services mapped to a Sigma logsource. */
  aliases: Map<string, string[]>;
}

export const EMPTY_ENTITY_CONTEXT: EntityContext = { proxies: [], aliases: new Map() };

export const MAX_ENTITY_LENGTH = 256;
const MAX_ENTITIES = 20;
const MAX_FIELDS = 1_000;
const MAX_DEPTH = 6;
const MAX_ADDRESSES_PER_FIELD = 50;

// Names are compared by normalized(): lowercase, without _ and -. Order counts:
// the first public address wins.
const IP_FIELDS = [
  'clientip', 'client.ip', 'client.address', 'cip', 'srcip', 'source.ip', 'sourceip', 'source.address', 'src',
  'sourceaddress', 'ipaddress', 'sourceipaddress', 'callerip', 'calleripaddress', 'httprequest.remoteip',
  'http.clientip', 'remoteip', 'remoteaddr', 'remoteaddress', 'remote.address',
  'trueclientip', 'cfconnectingip', 'xrealip', 'realip',
  'xforwardedfor', 'http.xforwardedfor', 'headers.xforwardedfor', 'http.request.header.xforwardedfor',
  'http.headers.xforwardedfor', 'forwardedfor', 'xff', 'forwarded',
  'net.sock.peer.addr', 'network.peer.address', 'net.peer.ip', 'peer.address',
  'userip', 'user.ip', 'attackerip', 'attacker.ip', 'ipaddr', 'ip',
];
const USER_FIELDS = [
  'user', 'username', 'user.name', 'user.id', 'userid', 'user.email', 'enduser.id', 'targetusername',
  'subjectusername', 'sourceusername', 'account', 'accountname', 'login', 'useridentity.username',
  'useridentity.arn', 'principal', 'usr',
];
const HOST_FIELDS = [
  'host', 'hostname', 'host.name', 'computer', 'computername', 'machine', 'machinename', 'node', 'nodename',
  'k8s.node.name', 'kubernetes.host',
];

// Prefixes that only say where the fields were put.
const CONTAINER = /^(?:metadata|attributes|fields|data|extra|context|labels|eventdata|event|resource)\./;

const NO_VALUE = new Set(['', '-', 'null', 'undefined', 'none', '(none)', 'n/a', 'unknown', 'anonymous', '(null)', '(unknown)']);

function normalized(name: string): string {
  return name.toLowerCase().replace(/[_-]/g, '');
}

/** Every plain value of the log by normalized name; the first of two equal names wins. */
function fieldsOf(log: LogEntry): Map<string, unknown[]> {
  const out = new Map<string, unknown[]>();
  let seen = 0;
  const add = (path: string, value: unknown) => {
    const values = (Array.isArray(value) ? value : [value]).filter(
      (v) => typeof v === 'string' || typeof v === 'number'
    );
    if (values.length === 0) return;
    let name = normalized(path);
    if (!out.has(name)) out.set(name, values);
    while (CONTAINER.test(name)) {
      name = name.replace(CONTAINER, '');
      if (!out.has(name)) out.set(name, values);
    }
  };
  const walk = (value: Record<string, unknown>, prefix: string, depth: number) => {
    for (const [key, item] of Object.entries(value)) {
      if (++seen > MAX_FIELDS) return;
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        if (depth < MAX_DEPTH) walk(item as Record<string, unknown>, `${prefix}${key}.`, depth + 1);
      } else {
        add(`${prefix}${key}`, item);
      }
    }
  };
  const { metadata, message: _message, service: _service, level: _level, time: _time, id: _id, ...top } = log;
  walk(top, '', 0);
  if (metadata && typeof metadata === 'object') walk(metadata, '', 0);
  return out;
}

/** The known names, each followed by its aliases (in both directions). */
function withAliases(names: string[], aliases: Map<string, string[]>): string[] {
  if (aliases.size === 0) return names;
  const other = new Map<string, string[]>();
  const link = (from: string, to: string) => other.set(from, [...(other.get(from) ?? []), to]);
  for (const [field, list] of aliases) {
    for (const alias of list) {
      link(normalized(field), normalized(alias));
      link(normalized(alias), normalized(field));
    }
  }
  return names.flatMap((name) => [name, ...(other.get(name) ?? [])]);
}

/**
 * The one address a field stands for. A list ("client, proxy1, proxy2") is read
 * from the right, because each hop appends what it saw and the left end is
 * whatever the client chose to send: the first address that is not a proxy is
 * the client. A public one goes before a private one.
 */
function addressOf(values: unknown[], proxies: AddressMatcher): { value: string; isPublic: boolean } | null {
  let inner: string | null = null;
  const parts = values.flatMap((v) => String(v).split(','));
  for (const part of parts.slice(-MAX_ADDRESSES_PER_FIELD).reverse()) {
    const address = parseAddress(part);
    if (!address || proxies.has(address)) continue;
    const kind = addressKind(address);
    if (kind === 'public') return { value: address, isPublic: true };
    if (kind === 'private') inner ??= address;
  }
  return inner === null ? null : { value: inner, isPublic: false };
}

function cleanName(raw: unknown): string | null {
  // eslint-disable-next-line no-control-regex
  const value = String(raw).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (NO_VALUE.has(value.toLowerCase())) return null;
  if (isHashedValue(value)) return value.slice(0, MAX_ENTITY_LENGTH);
  // Hidden by masking, whole or in part: two people could look the same.
  if (value.includes('***') || value.includes('[REDACTED')) return null;
  return storableText(value.toLowerCase().slice(0, MAX_ENTITY_LENGTH)).trim();
}

/**
 * Who a log talks about. `all` holds every address, user and host found,
 * `primary` the one the detection is grouped by: a public address, else a
 * private one, a user, a host, and the service when there is nothing else.
 */
export function entitiesOf(
  log: LogEntry,
  ctx: EntityContext
): { primary: DetectionEntity; all: DetectionEntity[] } {
  const fields = fieldsOf(log);
  const proxies = addressMatcher(ctx.proxies);
  const found = new Map<string, DetectionEntity>();
  const add = (entity: DetectionEntity) => {
    const id = `${entity.type}:${entity.value}`;
    if (!found.has(id) && found.size < MAX_ENTITIES) found.set(id, entity);
  };

  for (const name of withAliases(IP_FIELDS, ctx.aliases)) {
    const values = fields.get(name);
    const address = values && addressOf(values, proxies);
    if (address) add({ type: 'ip', value: address.value, isPublicIp: address.isPublic });
  }
  if (![...found.values()].some((e) => e.isPublicIp)) {
    const written = addressesInText(log.message ?? '').filter(
      (a) => addressKind(a) === 'public' && !proxies.has(a)
    );
    if (written.length === 1) add({ type: 'ip', value: written[0], isPublicIp: true });
  }
  for (const [type, names] of [['user', USER_FIELDS], ['host', HOST_FIELDS]] as const) {
    for (const field of withAliases(names, ctx.aliases)) {
      for (const raw of fields.get(field) ?? []) {
        const value = cleanName(raw);
        if (!value) continue;
        const address = isHashedValue(value) ? null : parseAddress(value);
        if (address && (addressKind(address) === 'nobody' || proxies.has(address))) continue;
        const name = address ?? (type === 'host' ? value.replace(/:\d{1,5}$/, '') : value);
        add({ type, value: name, isPublicIp: false });
      }
    }
  }

  const all = [...found.values()];
  const primary =
    all.find((e) => e.isPublicIp) ??
    all.find((e) => e.type === 'ip') ??
    all.find((e) => e.type === 'user') ??
    all.find((e) => e.type === 'host') ?? {
      type: 'service' as const,
      value: cleanName(log.service ?? '') ?? 'unknown',
      isPublicIp: false,
    };
  return { primary, all };
}
