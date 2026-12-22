/**
 * Built-in field aliases: the names SigmaHQ rules use (Sigma taxonomy and the
 * rules themselves) against the names logs arrive with (LogTide's own parsers,
 * OpenTelemetry, ECS, the shippers of each source). They apply only to mapped
 * services, and the exact field name always wins.
 */

export interface LogsourceTarget {
  product?: string;
  category?: string;
  service?: string;
}

export type SourceFamily = 'webserver' | 'process' | 'auditd' | 'cloudtrail';

/**
 * An alias is a field name, or "path?query": the first field joined with the
 * second by "?", so that a split URL reads as one. The first pair whose query
 * the log has wins; without any, the first path alone.
 */
const URI = [
  'request_uri', 'uri?args', 'uri?query_string', 'url.original', 'url.full',
  'http_path?http_query', 'url.path?url.query', 'path?query_string', 'url?query',
];
const QUERY = ['query_string', 'args', 'url.query', 'http_query'];
const PATH = ['http_path', 'url.path', 'path'];
const USER_AGENT = ['user_agent', 'http_user_agent', 'user_agent.original', 'http.user_agent', 'userAgent'];

const BUILT_IN: Record<SourceFamily, Record<string, string[]>> = {
  webserver: {
    'c-ip': ['client_ip', 'remote_addr', 'client.address', 'source.ip', 'src_ip'],
    's-ip': ['server_ip', 'server_addr', 'destination.ip'],
    'cs-method': ['http_method', 'request_method', 'method', 'http.request.method', 'http.method'],
    'cs-uri': URI,
    'c-uri': URI,
    // SigmaHQ web rules look for paths in cs-uri-query too: the whole URI first.
    'cs-uri-query': [...URI, ...QUERY],
    'c-uri-query': QUERY,
    'cs-uri-stem': PATH,
    'c-uri-stem': PATH,
    'sc-status': ['http_status', 'status', 'status_code', 'http.response.status_code', 'http.status_code'],
    'sc-bytes': ['response_bytes', 'body_bytes_sent', 'bytes_sent', 'http.response.body.size'],
    'cs-bytes': ['request_length', 'http.request.body.size'],
    'cs-user-agent': USER_AGENT,
    'c-useragent': USER_AGENT,
    'cs-referer': ['http_referer', 'referer', 'referrer', 'http.request.referrer'],
    'cs-referrer': ['http_referer', 'referer', 'referrer', 'http.request.referrer'],
    'cs-host': ['http_host', 'url.domain', 'server.address', 'host'],
    'cs-username': ['remote_user', 'user.name', 'username'],
    'cs-cookie': ['http_cookie', 'cookie'],
    'cs-version': ['http_version', 'http.version'],
  },
  process: {
    Image: ['process.executable', 'process.executable.path', 'process.path', 'exe'],
    CommandLine: ['process.command_line', 'command_line', 'cmdline'],
    ParentImage: ['process.parent.executable', 'parent.process.executable', 'parent_image'],
    ParentCommandLine: ['process.parent.command_line', 'parent.process.command_line', 'parent_command_line'],
    OriginalFileName: ['process.pe.original_file_name'],
    CurrentDirectory: ['process.working_directory'],
    User: ['user.name'],
    TargetFilename: ['file.path'],
    DestinationIp: ['destination.ip', 'destination.address'],
    DestinationPort: ['destination.port'],
    DestinationHostname: ['destination.domain'],
    SourceIp: ['source.ip'],
    SourcePort: ['source.port'],
    EventID: ['event_id', 'winlog.event_id', 'event.code'],
  },
  auditd: {
    exe: ['process.executable'],
    comm: ['process.name'],
    SYSCALL: ['syscall'],
    type: ['record_type', 'auditd.message_type'],
  },
  cloudtrail: {
    eventName: ['event.action', 'aws.cloudtrail.event_name'],
    eventSource: ['event.provider', 'aws.cloudtrail.event_source'],
    errorCode: ['aws.cloudtrail.error_code', 'error.code'],
    errorMessage: ['aws.cloudtrail.error_message', 'error.message'],
    sourceIPAddress: ['source.ip', 'source.address'],
    userAgent: ['user_agent.original'],
    'userIdentity.type': ['aws.cloudtrail.user_identity.type'],
    'userIdentity.arn': ['aws.cloudtrail.user_identity.arn'],
  },
};

/** Objects the shippers of a source put its own fields inside. */
const WRAPPERS: Record<SourceFamily, string[]> = {
  webserver: [],
  process: ['winlog.event_data', 'event_data', 'EventData'],
  auditd: ['auditd.log', 'auditd.data'],
  cloudtrail: ['detail'],
};

export function sourceFamilies(targets: LogsourceTarget[]): SourceFamily[] {
  const has = (key: keyof LogsourceTarget, ...values: string[]) =>
    targets.some((t) => values.includes(t[key]?.toLowerCase() ?? ''));
  const families: SourceFamily[] = [];
  if (has('category', 'webserver', 'proxy') || has('service', 'nginx', 'apache')) families.push('webserver');
  if (has('category', 'process_creation', 'network_connection', 'file_event') || has('service', 'sysmon')) families.push('process');
  if (has('service', 'auditd')) families.push('auditd');
  if (has('service', 'cloudtrail')) families.push('cloudtrail');
  return families;
}

export function builtInAliases(families: SourceFamily[]): { aliases: Map<string, string[]>; wrappers: string[] } {
  const aliases = new Map<string, string[]>();
  for (const family of families) {
    for (const [field, names] of Object.entries(BUILT_IN[family])) {
      aliases.set(field, [...new Set([...(aliases.get(field) ?? []), ...names])]);
    }
  }
  return { aliases, wrappers: families.flatMap((f) => WRAPPERS[f]) };
}

/** Every built-in alias, for the page that edits them. */
export function listBuiltInAliases(): Array<{ source: SourceFamily; field: string; aliases: string[] }> {
  return (Object.keys(BUILT_IN) as SourceFamily[]).flatMap((source) =>
    Object.entries(BUILT_IN[source]).map(([field, aliases]) => ({ source, field, aliases }))
  );
}
