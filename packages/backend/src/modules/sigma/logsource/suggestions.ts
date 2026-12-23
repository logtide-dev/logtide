/**
 * The common sources, recognized by the name of a service or by the fields of
 * its logs. A suggestion does nothing until someone confirms it.
 */

import type { LogsourceTarget } from './aliases.js';

export type SuggestionKind = 'nginx' | 'apache' | 'iis' | 'webserver' | 'sshd' | 'auditd' | 'sysmon' | 'cloudtrail' | 'postgresql';

export interface ServiceSuggestion {
  kind: SuggestionKind;
  reason: 'service_name' | 'fields';
  targets: LogsourceTarget[];
}

const word = (names: string) => new RegExp(`(^|[^a-z])(${names})([^a-z]|$)`, 'i');

/** Other software whose name holds the one of a server, and tools around a server. */
const NOT_A_SERVER =
  /apache[-_. ]?(kafka|airflow|spark|flink|cassandra|hadoop|zookeeper|activemq|artemis|druid|nifi|pulsar|solr|beam|hive|hbase|camel|superset|storm|iceberg|doris|pinot|couchdb|skywalking|ignite|kylin|zeppelin|tika|dubbo|rocketmq|karaf)|ssh[-_. ]?(keys?|keygen|tunnel|agent|client|config|ca|certs?)([^a-z]|$)|[-_.](exporter|backup)s?([^a-z]|$)/i;

const BY_NAME: Array<[SuggestionKind, RegExp]> = [
  ['nginx', /nginx/i],
  ['apache', word('apache2?|httpd')],
  ['iis', word('iis|w3svc')],
  ['webserver', word('traefik|caddy|haproxy')],
  ['sshd', word('sshd|ssh|openssh(-server)?')],
  ['auditd', word('auditd|audit-?d|auditbeat')],
  ['sysmon', /sysmon/i],
  ['cloudtrail', /cloud[-_.]?trail/i],
  ['postgresql', word('postgres(ql)?|postmaster|pg')],
];

const any = (keys: Set<string>, ...names: string[]) => names.some((n) => keys.has(n));

const BY_FIELDS: Array<[SuggestionKind, (keys: Set<string>) => boolean]> = [
  ['cloudtrail', (k) => (k.has('eventName') && k.has('eventSource')) || (k.has('detail.eventName') && k.has('detail.eventSource'))],
  ['sysmon', (k) =>
    (k.has('Image') && k.has('CommandLine') && k.has('EventID')) ||
    any(k, 'winlog.event_data.ProcessGuid', 'winlog.event_data.Image')],
  ['auditd', (k) => k.has('type') && any(k, 'a0', 'SYSCALL', 'syscall') && any(k, 'exe', 'a0')],
  ['webserver', (k) =>
    any(k, 'cs-method', 'http_method', 'request_method', 'http.request.method') &&
    any(k, 'cs-uri-query', 'http_path', 'request_uri', 'url.path', 'url.original') &&
    any(k, 'cs-user-agent', 'user_agent', 'http_user_agent', 'user_agent.original') &&
    any(k, 'c-ip', 'client_ip', 'remote_addr', 'client.address', 'source.ip')],
];

function targetsOf(kind: SuggestionKind, service: string): LogsourceTarget[] {
  switch (kind) {
    case 'nginx':
    case 'apache':
    case 'iis':
      return [{ category: 'webserver' }, { service: kind }];
    case 'webserver':
      return [{ category: 'webserver' }];
    case 'sshd':
    case 'auditd':
      return [{ product: 'linux', service: kind }];
    case 'sysmon': {
      const product = /linux|lnx/i.test(service) ? 'linux' : 'windows';
      return [
        { product, service: 'sysmon' },
        { product, category: 'process_creation' },
        { product, category: 'network_connection' },
        { product, category: 'file_event' },
      ];
    }
    case 'cloudtrail':
      return [{ product: 'aws', service: 'cloudtrail' }];
    case 'postgresql':
      return [{ category: 'database' }, { product: 'sql', category: 'application' }];
  }
}

export function suggestByName(service: string): ServiceSuggestion | null {
  if (NOT_A_SERVER.test(service)) return null;
  const found = BY_NAME.find(([, pattern]) => pattern.test(service));
  return found ? { kind: found[0], reason: 'service_name', targets: targetsOf(found[0], service) } : null;
}

export function suggestForService(service: string, metadataKeys: string[]): ServiceSuggestion | null {
  const named = suggestByName(service);
  if (named) return named;
  const keys = new Set(metadataKeys);
  const found = BY_FIELDS.find(([, test]) => test(keys));
  return found ? { kind: found[0], reason: 'fields', targets: targetsOf(found[0], service) } : null;
}
