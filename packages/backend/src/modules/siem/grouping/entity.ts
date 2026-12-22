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
  /**
   * For a log of a service mapped to a Sigma logsource: the fields as the
   * rules see them, and the names an alias stands behind. See reader.ts.
   */
  mapped?: { view: Record<string, unknown>; names: string[] };
}

export const EMPTY_ENTITY_CONTEXT: EntityContext = { proxies: [] };

export const MAX_ENTITY_LENGTH = 256;
const MAX_ENTITIES = 20;
const MAX_FIELDS = 1_000;
const MAX_DEPTH = 6;
const MAX_ADDRESSES_PER_FIELD = 50;

// Names are compared by normalized(): lowercase, without _ and -. Order counts:
// the first public address wins. The headers a proxy only passes on
// (X-Real-IP, True-Client-IP) come after X-Forwarded-For, to which it appends
// the address it saw: a client can write any of them.
const IP_FIELDS = [
  'clientip', 'client.ip', 'client.address', 'cip', 'srcip', 'source.ip', 'sourceip', 'source.address', 'src',
  'sourceaddress', 'ipaddress', 'sourceipaddress', 'callerip', 'calleripaddress', 'httprequest.remoteip',
  'http.clientip', 'remoteip', 'remoteaddr', 'remoteaddress', 'remote.address',
  'xforwardedfor', 'http.xforwardedfor', 'headers.xforwardedfor', 'http.request.header.xforwardedfor',
  'http.headers.xforwardedfor', 'forwardedfor', 'xff', 'forwarded',
  'cfconnectingip', 'trueclientip', 'xrealip', 'realip',
  'net.sock.peer.addr', 'network.peer.address', 'net.peer.ip', 'peer.address',
  'userip', 'user.ip', 'attackerip', 'attacker.ip', 'ipaddr', 'ip',
];
const USER_FIELDS = [
  'user', 'username', 'user.name', 'user.id', 'userid', 'user.email', 'enduser.id', 'targetusername',
  'subjectusername', 'sourceusername', 'account', 'accountname', 'login', 'useridentity.username',
  'useridentity.arn', 'principal', 'usr', 'csusername',
];
const HOST_FIELDS = [
  'host', 'hostname', 'host.name', 'computer', 'computername', 'machine', 'machinename', 'node', 'nodename',
  'k8s.node.name', 'kubernetes.host',
];

const KNOWN_FIELDS = new Set([...IP_FIELDS, ...USER_FIELDS, ...HOST_FIELDS]);
/** Fields that say who did it. A host does not: ingestion writes it on every log that names one. */
const WHO_FIELDS = [...IP_FIELDS, ...USER_FIELDS];

// Prefixes that only say where the fields were put.
const CONTAINER = /^(?:metadata|attributes|fields|data|extra|context|labels|eventdata|event|resource)\./;

const NO_VALUE = new Set(['', '-', 'null', 'undefined', 'none', '(none)', 'n/a', 'unknown', 'anonymous', '(null)', '(unknown)']);

function normalized(name: string): string {
  return name.toLowerCase().replace(/[_-]/g, '');
}

const plainValues = (value: unknown) =>
  (Array.isArray(value) ? value : [value]).filter((v) => typeof v === 'string' || typeof v === 'number');

/** Every plain value of the log by normalized name; the first of two equal names wins. */
function fieldsOf(log: LogEntry): Map<string, unknown[]> {
  const out = new Map<string, unknown[]>();
  let seen = 0;
  const add = (path: string, value: unknown) => {
    const values = plainValues(value);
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

/**
 * Adds what the mapping of the service makes readable. Returns the names an
 * alias of the organization or of LogTide stands behind: they are read before
 * the others, so that a rule and the grouping mean the same person.
 */
function addMapped(fields: Map<string, unknown[]>, mapped: EntityContext['mapped']): Set<string> {
  const first = new Set<string>();
  if (!mapped) return first;
  for (const [key, value] of Object.entries(mapped.view)) {
    const name = normalized(key);
    if (!KNOWN_FIELDS.has(name) || fields.has(name)) continue;
    const values = plainValues(value);
    if (values.length > 0) fields.set(name, values);
  }
  for (const field of mapped.names) {
    const name = normalized(field);
    if (!KNOWN_FIELDS.has(name) || first.has(name)) continue;
    const values = plainValues(mapped.view[field]);
    if (values.length === 0) continue;
    fields.set(name, values);
    first.add(name);
  }
  return first;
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

// Lines whose writer puts the address it saw in a fixed place: access logs at
// the start, sshd at the end. Anything else in them is what the client sent.
const ACCESS_LINE = /^\s*(\S+) \S+ \S+ ["[]/;
const SSHD_LINE = /\bfrom (\S+) port \d{1,5}(?: ssh2)?(?: \[preauth\])?\s*$/;
// The usual nginx format ends with X-Forwarded-For, after referer and agent. A quote a client sends is escaped.
const FORWARDED_AT_END = /\] "[^"]*" \d{3} (?:\d+|-) "[^"]*" "[^"]*" "([^"]*)"\s*$/;

/**
 * The address a message is about. In a line with a place for the address its
 * writer saw only that one counts, also when it is private or a proxy: any
 * other was sent by the client. In other texts, the only public one.
 */
function addressOfMessage(message: string, proxies: AddressMatcher): { value: string; isPublic: boolean } | null {
  for (const line of [ACCESS_LINE, SSHD_LINE]) {
    const seen = line.exec(message)?.[1];
    if (!seen || !parseAddress(seen)) continue;
    const own = addressOf([seen], proxies);
    if (own?.isPublic || line !== ACCESS_LINE) return own;
    const forwarded = FORWARDED_AT_END.exec(message)?.[1];
    return (forwarded ? addressOf([forwarded], proxies) : null) ?? own;
  }
  const written = addressesInText(message).filter((a) => addressKind(a) === 'public' && !proxies.has(a));
  return written.length === 1 ? { value: written[0], isPublic: true } : null;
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
  const mapped = addMapped(fields, ctx.mapped);
  const inOrder = (names: string[]) =>
    mapped.size === 0 ? names : [...names.filter((n) => mapped.has(n)), ...names.filter((n) => !mapped.has(n))];
  const proxies = addressMatcher(ctx.proxies);
  const found = new Map<string, DetectionEntity>();
  const add = (entity: DetectionEntity) => {
    const id = `${entity.type}:${entity.value}`;
    if (!found.has(id) && found.size < MAX_ENTITIES) found.set(id, entity);
  };

  for (const name of inOrder(IP_FIELDS)) {
    const values = fields.get(name);
    const address = values && addressOf(values, proxies);
    if (address) add({ type: 'ip', value: address.value, isPublicIp: address.isPublic });
  }
  // A message quotes what clients send. It only names somebody when no field does.
  const named = WHO_FIELDS.some((name) =>
    fields.get(name)?.some((v) => !NO_VALUE.has(String(v).trim().toLowerCase()))
  );
  if (!named) {
    const address = addressOfMessage(log.message ?? '', proxies);
    if (address) add({ type: 'ip', value: address.value, isPublicIp: address.isPublic });
  }
  for (const [type, names] of [['user', USER_FIELDS], ['host', HOST_FIELDS]] as const) {
    for (const field of inOrder(names)) {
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
