// The same three formats the shipped Fluent Bit files read (docker/parsers.conf),
// for those who send raw lines. <pri> is optional here.

const PRI = String.raw`(?:<(\d{1,3})>)?`;

// pri 1 time host app procid msgid structured-data [message]
const RFC5424 = new RegExp(
  String.raw`^<(\d{1,3})>1 (\S+) (\S+) (\S+) (\S+) (\S+) ` +
    String.raw`(-|(?:\[(?:[^\]"\\]|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S])*\])+)(?: ([\s\S]*))?$`
);

// A first word that is the program ("kernel:", "sshd[1]:") and not the host
const NOT_A_TAG = String.raw`(?![\w./()-]+(?:\[[^\]\s]*\]:?|:)(?: |$))`;

// host, program, [pid], then the text. The colon belongs to the program only right after it.
const HOST_TAG_TEXT =
  String.raw`(?:${NOT_A_TAG}(\[[0-9A-Fa-f.]*:[^ \]]*\]|[^ %\[][^ ]*)(?:(?: :)? +|$))?` +
  String.raw`(?:([^ :\[\]%][^ :\[\]]*)(?:\[([^\]\s]*)\])?(?::| |$) *)?([\s\S]*)$`;

// The forward format of rsyslog: an RFC 3339 time and no version
const RFC3339 = new RegExp(
  `^${PRI}` + String.raw`(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?) +` + HOST_TAG_TEXT
);

// The traditional format, with what Cisco adds: sequence number, "*", year, milliseconds
const RFC3164 = new RegExp(
  `^${PRI}` +
    String.raw`(?:\d+: +(?:([^ ]+): +)?)?[*.]?` +
    String.raw`((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +\d{1,2}(?: \d{4})? \d{2}:\d{2}:\d{2}(?:\.\d+)?)` +
    String.raw`(?:(?: [A-Z]{2,5})?:)?(?: +|$)` +
    HOST_TAG_TEXT
);

const given = (value: string | undefined) => (value === undefined || value === '-' ? undefined : value);

function fields(pri: string | undefined, rest: Record<string, string | undefined>) {
  const out: Record<string, unknown> = {};
  if (pri !== undefined) {
    const priority = parseInt(pri, 10);
    Object.assign(out, { priority, facility: Math.floor(priority / 8), severity: priority % 8 });
  }
  for (const [key, value] of Object.entries(rest)) {
    if (value !== undefined) out[key] = value;
  }
  // a number when it is one, "web.1" stays text
  if (/^\d+$/.test(rest.pid ?? '')) out.pid = Number(rest.pid);
  return out;
}

export function parseSyslog(message: string): Record<string, unknown> | null {
  const line = message.replace(/[\r\n]+$/, '');

  const m5424 = RFC5424.exec(line);
  if (m5424) {
    const [, pri, timestamp, hostname, appname, pid, msgid, structured, msg] = m5424;
    return fields(pri, {
      timestamp: given(timestamp),
      hostname: given(hostname),
      appname: given(appname),
      pid: given(pid),
      msgid: given(msgid),
      structured_data: given(structured),
      syslog_message: (msg ?? '').replace(/^ *\uFEFF/, '').replace(/^ +/, ''),
    });
  }

  const m3339 = RFC3339.exec(line);
  if (m3339) {
    const [, pri, timestamp, hostname, appname, pid, msg] = m3339;
    return fields(pri, { timestamp, hostname, appname, pid: given(pid), syslog_message: msg });
  }

  const m3164 = RFC3164.exec(line);
  if (m3164) {
    const [, pri, origin, timestamp, host, appname, pid, msg] = m3164;
    return fields(pri, { timestamp, hostname: host ?? origin, appname, pid: given(pid), syslog_message: msg });
  }

  return null;
}
