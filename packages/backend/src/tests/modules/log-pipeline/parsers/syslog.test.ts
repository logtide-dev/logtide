import { describe, it, expect } from 'vitest';
import { parseSyslog } from '../../../../modules/log-pipeline/parsers/syslog.js';

describe('parseSyslog', () => {
  it('parses RFC 3164 format', () => {
    const line = 'Jan 15 12:00:00 myhost myapp[1234]: Connection established';
    const result = parseSyslog(line);
    expect(result?.hostname).toBe('myhost');
    expect(result?.appname).toBe('myapp');
    expect(result?.pid).toBe(1234);
    expect(result?.syslog_message).toBe('Connection established');
  });

  it('parses RFC 3164 without PID', () => {
    const line = 'Mar 20 08:15:30 server nginx: worker process 123 exited';
    const result = parseSyslog(line);
    expect(result?.hostname).toBe('server');
    expect(result?.appname).toBe('nginx');
    expect(result?.pid).toBeUndefined();
  });

  it('parses RFC 5424 format', () => {
    const line = '<34>1 2024-01-15T12:00:00.000Z myhost myapp 1234 - - Connection established';
    const result = parseSyslog(line);
    expect(result?.priority).toBe(34);
    expect(result?.hostname).toBe('myhost');
    expect(result?.syslog_message).toBe('Connection established');
  });

  it('reads the reported RFC 5424 line of rsyslog', () => {
    const text = '[origin software="rsyslogd" x-info="https://www.rsyslog.com"] exiting on signal 15.';
    const result = parseSyslog(`<46>1 2026-12-22T18:49:37.953902+01:00 node0 rsyslogd - - -  ${text}`);
    expect(result).toEqual({
      priority: 46,
      facility: 5,
      severity: 6,
      timestamp: '2026-12-22T18:49:37.953902+01:00',
      hostname: 'node0',
      appname: 'rsyslogd',
      syslog_message: text,
    });
  });

  it('keeps structured data, msgid and a procid that is not a number', () => {
    const sd = '[ex@1 a="x\\]y" b="q\\"z"][ex@2 c="[1] 2"]';
    const result = parseSyslog(`<12>1 2026-12-22T18:49:37Z node0 app web.1 ID47 ${sd} got [x] done]`);
    expect(result).toMatchObject({
      pid: 'web.1',
      msgid: 'ID47',
      structured_data: sd,
      syslog_message: 'got [x] done]',
    });
  });

  it('reads RFC 5424 without a message, and drops a BOM', () => {
    expect(parseSyslog('<14>1 - - - - - -')).toMatchObject({ syslog_message: '' });
    expect(parseSyslog('<14>1 - node0 app - - - \uFEFFhi')).toMatchObject({ syslog_message: 'hi' });
  });

  it.each([
    ['<46>2026-12-22T18:49:37.9+01:00 node0 rsyslogd: see https://x.y', 'node0', 'rsyslogd', 'see https://x.y'],
    ['<30>Dec 22 18:49:37 node0 systemd Acquired socket https://e.org', 'node0', 'systemd', 'Acquired socket https://e.org'],
    ['<22>Dec 22 18:49:37 mx postfix/smtpd[44]: connect', 'mx', 'postfix/smtpd', 'connect'],
    ['<134>Dec 22 18:49:37 filterlog[123]: 5,,,match', undefined, 'filterlog', '5,,,match'],
    ['<189>45: *Dec 22 18:49:37.123: %SYS-5-CONFIG_I: done', undefined, undefined, '%SYS-5-CONFIG_I: done'],
    ['<166>Dec 22 2026 18:49:37 fw1 : %ASA-6-302013: Built', 'fw1', undefined, '%ASA-6-302013: Built'],
    ['<46>2026-12-22T18:49:37Z [2001:db8::7] app: v6', '[2001:db8::7]', 'app', 'v6'],
    ['<30>Dec 22 18:49:37 [fe80::1] app: v6', '[fe80::1]', 'app', 'v6'],
  ])('reads %s', (line, hostname, appname, text) => {
    const result = parseSyslog(line);
    expect(result?.hostname).toBe(hostname);
    expect(result?.appname).toBe(appname);
    expect(result?.syslog_message).toBe(text);
  });

  it('returns null for non-syslog', () => {
    expect(parseSyslog('hello world')).toBeNull();
  });
});
