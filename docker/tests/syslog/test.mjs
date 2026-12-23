// See run.sh. A fake LogTide on :8080, Fluent Bit with the files of docker/, syslog on :514 and :601.
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import http from 'node:http';
import net from 'node:net';
import { isDeepStrictEqual } from 'node:util';

const TZ_OFFSET = 2;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The time of a line without a year or a zone, as SYSLOG_TZ_OFFSET reads it
function bsd(month, day, clock, year) {
  const at = (y) => Date.parse(`${y}-${month}-${String(day).padStart(2, '0')}T${clock}Z`) - TZ_OFFSET * 3600_000;
  let y = year ?? new Date().getUTCFullYear();
  if (year === undefined && at(y) > Date.now() + 2 * 86400_000) y--;
  return new Date(at(y)).toISOString();
}
const iso = (s) => new Date(s).toISOString();
const NOW = 'now';
const T = 'Dec 22 18:49:37';
const t = bsd(12, 22, '18:49:37');
const Z = '2026-12-22T18:49:37Z';

const rec = (level, service, message, hostname, metadata) => ({
  level, service, message, ...(hostname && { hostname }), ...(metadata && { metadata }),
});
const cases = [];
const add = (name, key, line, time, want, only) => cases.push({ name, key, line, time, want, only });
const whole = (name, key, line, level) => add(name, key, line, NOW, rec(level, 'syslog', line));

// RFC 5424
const origin = '[origin software="rsyslogd" swVersion="8.2504.0" x-pid="873" x-info="https://www.rsyslog.com"] exiting on signal 15.';
add('5424 reported line', 'exiting on signal 15', `<46>1 2026-12-22T18:49:37.953902+01:00 node0 rsyslogd - - -  ${origin}`,
  iso('2026-12-22T17:49:37.953Z'), rec('info', 'rsyslogd', origin, 'node0'));
add('5424 no fraction, Z', 'k02', `<13>1 ${Z} node0 app 77 - - no fraction k02`, iso(Z),
  rec('notice', 'app', 'no fraction k02', 'node0', { procid: '77' }));
add('5424 procid web.1, msgid', 'k03', '<11>1 2026-12-22T18:49:37.5-05:00 node0 app web.1 ID47 - took: 3 ms k03',
  iso('2026-12-22T23:49:37.500Z'), rec('error', 'app', 'took: 3 ms k03', 'node0', { procid: 'web.1', msgid: 'ID47' }));
add('5424 all nil', 'k04', '<34>1 - - - - - - only text k04', NOW, rec('critical', 'syslog', 'only text k04'));
add('5424 structured data', 'k05', `<14>1 ${Z} node0 app - - [ex@1 a="1" b="2"] with data k05`, iso(Z),
  rec('info', 'app', 'with data k05', 'node0', { structured_data: '[ex@1 a="1" b="2"]' }));
const sd = '[ex@1 a="x\\]y" b="q\\"z"][ex@2 c="[1] 2"]';
add('5424 escapes, brackets in text', 'k06', `<12>1 ${Z} node0 app - - ${sd} got [x] done] k06`, iso(Z),
  rec('warning', 'app', 'got [x] done] k06', 'node0', { structured_data: sd }));
add('5424 no message, with data', 'k07', `<14>1 ${Z} node0 app - - [ex@1 a="k07"]`, iso(Z),
  rec('info', 'app', '[ex@1 a="k07"]', 'node0', { structured_data: '[ex@1 a="k07"]' }));
add('5424 no message at all', 'k08', `<14>1 ${Z} node0 app - k08 -`, iso(Z),
  rec('info', 'app', `<14>1 ${Z} node0 app - k08 -`, 'node0', { msgid: 'k08' }));
add('5424 BOM', 'k09', `<15>1 ${Z} node0 app - - - \uFEFFafter a BOM k09`, iso(Z),
  rec('debug', 'app', 'after a BOM k09', 'node0'));
add('5424 two lines in a datagram', 'k10', `<14>1 ${Z} node0 app - - - first\nsecond k10`, iso(Z),
  rec('info', 'app', 'first\nsecond k10', 'node0'), 'udp');

// RFC 3339 time without version (the forward format of rsyslog)
add('3339 rsyslog forward', 'k11', '<46>2026-12-22T18:49:37.953902+01:00 node0 rsyslogd: started https://x.y k11',
  iso('2026-12-22T17:49:37.953Z'), rec('info', 'rsyslogd', 'started https://x.y k11', 'node0'));
add('3339 pid, no fraction', 'k12', `<38>${Z} node0 sshd[812]: Accepted publickey k12`, iso(Z),
  rec('info', 'sshd', 'Accepted publickey k12', 'node0', { procid: '812' }));
add('3339 ESXi', 'k13', '<166>2026-12-22T18:49:37.953Z esxi01 Hostd: info hostd[210] [Originator@6876] k13',
  iso('2026-12-22T18:49:37.953Z'), rec('info', 'Hostd', 'info hostd[210] [Originator@6876] k13', 'esxi01'));

// RFC 3164 and what devices send in its place
const bsdCase = (name, key, pri, rest, level, service, message, hostname, procid, time = t, tag) =>
  add(name, key, `<${pri}>${rest}`, time,
    rec(level, service, message, hostname, procid || tag ? { ...(tag && { tag }), ...(procid && { procid }) } : undefined));
bsdCase('3164 program[pid]:', 'k14', 38, `${T} node0 sshd[812]: Failed password k14`, 'info', 'sshd', 'Failed password k14', 'node0', '812');
bsdCase('3164 no colon', 'k15', 30, `${T} node0 systemd Acquired UNIX socket https://e.org/k15`, 'info', 'systemd', 'Acquired UNIX socket https://e.org/k15', 'node0');
bsdCase('3164 [pid] no colon', 'k16', 30, `${T} node0 dockerd[9] pulled image: alpine k16`, 'info', 'dockerd', 'pulled image: alpine k16', 'node0', '9');
bsdCase('3164 colon later', 'k17', 4, `${T} node0 kernel Out of memory: killed k17`, 'warning', 'kernel', 'Out of memory: killed k17', 'node0');
bsdCase('3164 systemd-logind', 'k18', 38, `${T} node0 systemd-logind[1]: New session k18`, 'info', 'systemd-logind', 'New session k18', 'node0', '1');
bsdCase('3164 postfix/smtpd', 'k19', 22, `${T} mx postfix/smtpd[44]: connect from unknown k19`, 'info', 'postfix/smtpd', 'connect from unknown k19', 'mx', '44');
bsdCase('3164 CRON', 'k20', 78, `${T} node0 CRON[5]: (root) CMD (true) k20`, 'info', 'CRON', '(root) CMD (true) k20', 'node0', '5');
bsdCase('3164 app(name)', 'k21', 14, `${T} node0 app(worker): ready k21`, 'info', 'app', 'ready k21', 'node0', undefined, t, 'app(worker)');
bsdCase('3164 kernel:', 'k22', 6, `${T} node0 kernel: [12345.6] eth0: link up k22`, 'info', 'kernel', '[12345.6] eth0: link up k22', 'node0');
bsdCase('3164 day with a space', 'k23', 14, 'Dec  5 01:02:03 node0 cron: padded k23', 'info', 'cron', 'padded k23', 'node0', undefined, bsd(12, 5, '01:02:03'));
bsdCase('pfSense, no host', 'k24', 134, `${T} filterlog[123]: 5,,,1000,em0,match,block k24`, 'info', 'filterlog', '5,,,1000,em0,match,block k24', undefined, '123');
bsdCase('no host, no pid', 'k25', 6, `${T} kernel: device up k25`, 'info', 'kernel', 'device up k25');
bsdCase('MikroTik BSD', 'k26', 30, `${T} MikroTik system,info,account user admin logged in k26`, 'info', 'system', 'user admin logged in k26', 'MikroTik', undefined, t, 'system,info,account');
bsdCase('Synology', 'k27', 14, `${T} DiskStation Connection: User [admin] from [10.0.0.2] k27`, 'info', 'Connection', 'User [admin] from [10.0.0.2] k27', 'DiskStation');
bsdCase('Ubiquiti', 'k28', 4, `${T} U6-Pro,f492bfd11111,U6-Pro-6.6.55: kernel: [1.0] ath0 up k28`, 'warning', 'kernel', '[1.0] ath0 up k28', 'U6-Pro,f492bfd11111,U6-Pro-6.6.55:');
bsdCase('OpenWrt', 'k29', 30, `${T} OpenWrt dnsmasq-dhcp[1]: DHCPACK(br-lan) 10.0.0.5 k29`, 'info', 'dnsmasq-dhcp', 'DHCPACK(br-lan) 10.0.0.5 k29', 'OpenWrt', '1');
bsdCase('Cisco sequence, ms', 'k30', 189, '45: *Dec 22 18:49:37.123: %SYS-5-CONFIG_I: Configured from console k30', 'notice', 'syslog',
  '%SYS-5-CONFIG_I: Configured from console k30', undefined, undefined, bsd(12, 22, '18:49:37.123'));
bsdCase('Cisco sequence, origin, zone', 'k31', 189, '000046: sw9: Dec 22 18:49:37 CET: %LINK-3-UPDOWN: up k31', 'notice', 'sw9', '%LINK-3-UPDOWN: up k31', 'sw9');
bsdCase('Cisco host, no sequence', 'k32', 187, `${T} sw1 %LINK-3-UPDOWN: Interface Gi0/1 k32`, 'error', 'sw1', '%LINK-3-UPDOWN: Interface Gi0/1 k32', 'sw1');
bsdCase('Cisco ASA with year', 'k33', 166, 'Dec 22 2026 18:49:37 fw1 : %ASA-6-302013: Built connection k33', 'info', 'fw1', '%ASA-6-302013: Built connection k33', 'fw1', undefined, bsd(12, 22, '18:49:37', 2026));
bsdCase('3164 text right after [pid]', 'k41', 30, `${T} node0 prog[7]text k41`, 'info', 'prog', 'text k41', 'node0', '7');
bsdCase('3164 unclosed bracket', 'k42', 30, `${T} node0 prog[oops k42`, 'info', 'prog', '[oops k42', 'node0');
bsdCase('3164 month in capitals', 'k43', 30, 'DECEMBER 22 18:49:37 node0 prog: capitals k43', 'info', 'prog', 'capitals k43', 'node0');
add('5424 keeps the whole APP-NAME', 'k44', `<14>1 ${Z} node0 app(worker) - - - full k44`, iso(Z),
  rec('info', 'app(worker)', 'full k44', 'node0'));
add('5424 IPv6 host in brackets', 'k45', `<14>1 ${Z} [fe80::1%eth0] app - - - v6 k45`, iso(Z),
  rec('info', 'app', 'v6 k45', '[fe80::1%eth0]'));
add('3339 IPv6 host in brackets', 'k46', `<14>${Z} [2001:db8::7] app: v6 k46`, iso(Z),
  rec('info', 'app', 'v6 k46', '[2001:db8::7]'));
bsdCase('3164 IPv6 host in brackets', 'k47', 14, `${T} [fe80::1] app: v6 k47`, 'info', 'app', 'v6 k47', '[fe80::1]');
add('Cisco, UTC in the line', 'k48', '<189>46: Dec 22 2026 18:49:37 UTC: %SYS-5-CONFIG_I: Configured k48', iso('2026-12-22T18:49:37Z'),
  rec('notice', 'syslog', '%SYS-5-CONFIG_I: Configured k48'));
add('3164 very long program name', 'k34', `<14>${T} node0 ${'p'.repeat(150)}: long name k34`, t,
  rec('info', 'p'.repeat(100), 'long name k34', 'node0', { tag: 'p'.repeat(150) }));

// Unrecognized: whole, with the severity of <pri>
whole('nc test line', 'k35', '<14>Test syslog message from terminal k35', 'info');
whole('no <pri>', 'k36', 'just text: with a colon https://x.y k36', 'info');
whole('Fortinet', 'k37', '<187>date=2026-12-22 time=18:49:37 devname="fg" msg="a: b" k37', 'error');
whole('MikroTik default', 'k38', '<134>system,info,account user admin logged in k38', 'info');
whole('broken structured data', 'k39', `<11>1 ${Z} node0 app - - [ex a="1 k39`, 'error');
whole('40 kB line', 'k40', `<12>${'x'.repeat(40000)} end k40`, 'warning');

const got = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    for (const l of body.split('\n')) if (l.trim()) got.push(JSON.parse(l));
    res.end('{}');
  });
});
await new Promise((r) => server.listen(8080, '127.0.0.1', r));

let fbLog = '';
const connect = (port = 514) => new Promise((resolve, reject) => {
  const s = net.connect(port, '127.0.0.1', () => resolve(s));
  s.setNoDelay(true);
  s.on('error', reject);
});
async function start(zone) {
  const fb = spawn('/fluent-bit/bin/fluent-bit', ['-c', '/fluent-bit/etc/fluent-bit.conf'], {
    env: { ...process.env, LOGTIDE_API_HOST: '127.0.0.1', LOGTIDE_API_KEY: 'lp_test', ...zone },
  });
  fb.stdout.on('data', (d) => (fbLog += d));
  fb.stderr.on('data', (d) => (fbLog += d));
  for (let i = 0; ; i++) {
    try { (await connect()).end(); (await connect(601)).end(); return fb; } catch (e) { if (i > 50) throw new Error(`Fluent Bit did not listen\n${fbLog}`); await sleep(200); }
  }
}
const stop = (fb) => new Promise((r) => { fb.on('exit', r); fb.kill('SIGTERM'); });
let fb = await start({ SYSLOG_TZ_OFFSET: String(TZ_OFFSET) });

async function settle() {
  let n = -1;
  while (n !== got.length) { n = got.length; await sleep(2500); }
}

const failures = [];
let checked = 0;
const over = (proto) => cases.filter((c) => !c.only || c.only === proto);
function check(proto, sent = over(proto)) {
  const records = got.splice(0);
  for (const c of sent) {
    checked++;
    const found = records.filter((r) => JSON.stringify(r).includes(c.key));
    const problems = [];
    if (found.length !== 1) problems.push(`${found.length} records`);
    else {
      const { time, ...rest } = found[0];
      if (!isDeepStrictEqual(rest, c.want)) problems.push(`got  ${JSON.stringify(rest).slice(0, 400)}\n     want ${JSON.stringify(c.want).slice(0, 400)}`);
      if (c.time === NOW) {
        if (!(Math.abs(Date.parse(time) - Date.now()) < 120_000)) problems.push(`time ${time}, want the time of arrival`);
      } else if (String(time).slice(0, 23) !== c.time.slice(0, 23)) problems.push(`time ${time}, want ${c.time}`);
    }
    if (problems.length) failures.push(`${proto} ${c.name}\n     ${problems.join('\n     ')}`);
    else console.log(`ok  ${proto} ${c.name}`);
  }
}

const udp = dgram.createSocket('udp4');
for (const c of over('udp')) {
  await new Promise((r) => udp.send(Buffer.from(`${c.line}\n`), 514, '127.0.0.1', r));
  await sleep(10);
}
await settle();
check('udp');

const tcp = await connect();
tcp.on('error', () => {});
// every other line ends with CR LF, as some devices do
tcp.write(over('tcp').map((c, i) => c.line + (i % 2 ? '\r\n' : '\n')).join(''));
await settle();
tcp.end();
check('tcp');
udp.close();

// RFC 6587 octet counting on its own port: messages may hold line breaks, empty lines too
const frame = (line) => `${Buffer.byteLength(line)} ${line}`;
add('octet counting, empty line inside', 'k49', `<14>1 ${Z} node0 app - - - first\n\nthird k49`, iso(Z),
  rec('info', 'app', 'first\n\nthird k49', 'node0'), 'octet');
const framed = cases.filter((c) => c.only !== 'tcp');
let octet = await connect(601);
octet.write(framed.map((c) => frame(c.line)).join(''));
await settle();
check('octet', framed);
// the same connection, frames cut anywhere across packets
const small = framed.filter((c) => c.line.length < 200);
const bytes = Buffer.from(small.map((c) => frame(c.line)).join(''));
for (let i = 0; i < bytes.length; i += 97) { octet.write(bytes.subarray(i, i + 97)); await sleep(5); }
await settle();
octet.end();
check('octet in pieces', small);

// Octet counting sent to port 514, each message ending with a line break
const counted = over('tcp').filter((c) => c.line.startsWith('<'));
const wrong = await connect();
wrong.write(counted.map((c, i) => (i % 2 ? `${frame(c.line)}\n` : frame(`${c.line}\n`))).join(''));
await settle();
check('octet on 514', counted);

// An empty line, or a NUL, after each message: Fluent Bit 4.2 repeats the message without its first characters
const short = counted.filter((c) => c.line.length < 1000);
wrong.write(short.map((c, i) => `${c.line}\n${i % 2 ? '\n' : '\0'}`).join(''));
await settle();
check('empty lines', short);
wrong.end();

// No setting for the offset: the zone of TZ, summer time included
await stop(fb);
fb = await start({ SYSLOG_TZ_OFFSET: '', TZ: 'Europe/Rome' });
const zoned = [
  ['summer', 'z01', 'Jul 10 2026 14:00:00 fw1 : %ASA-6-1: z01', '2026-07-10T12:00:00Z'],
  ['winter', 'z02', 'Dec 22 2026 14:00:00 fw1 : %ASA-6-1: z02', '2026-12-22T13:00:00Z'],
].map(([name, key, rest, time]) => ({ name: `TZ, ${name}`, key, line: `<166>${rest}`, time: iso(time), want: rec('info', 'fw1', `%ASA-6-1: ${key}`, 'fw1') }))
  .concat(cases.filter((c) => ['exiting on signal 15', 'k03', 'k11', 'k48'].includes(c.key)));
const last = await connect();
last.write(zoned.map((c) => `${c.line}\n`).join(''));
await settle();
check('zone', zoned);

// What is lost, only reported: these senders are set up wrong
const texts = () => JSON.stringify(got.splice(0).map((r) => String(r.message).slice(0, 60)));
async function report(name, port, parts) {
  const s = await connect(port);
  let closed = false;
  s.on('close', () => (closed = true));
  s.on('error', () => {});
  const from = fbLog.length;
  for (const p of parts) { s.write(p); await sleep(300); }
  await settle();
  const warned = [...new Set(fbLog.slice(from).split('\n').filter((l) => /syslog\.\d/.test(l)).map((l) => l.replace(/^.*?\]\s*/, '').slice(0, 110)))];
  console.log(`--  ${name}: arrived ${texts()}, connection ${closed ? 'closed' : 'open'}, log ${JSON.stringify(warned.slice(0, 3))}`);
  s.destroy();
}
await report('601, plain lines', 601, ['<14>plain one\n<14>plain two\n', '<14>plain three\n']);
await report('601, count too small', 601, [frame('<14>good'), '5 <14>short', frame('<14>after')]);
await report('601, count too large', 601, [frame('<14>good'), '20 <14>long', frame('<14>after one'), frame('<14>after two')]);
await report('601, count of zero', 601, [frame('<14>good'), '0 ', frame('<14>after')]);
await report('601, line break outside the count', 601, [`${frame('<14>good')}\n${frame('<14>after')}\n`]);
await report('601, 300 kB message', 601, [frame(`<14>${'x'.repeat(300000)}`), frame('<14>after')]);
await report('514, counts without line breaks', 514, [frame('<14>one'), frame('<14>two')]);
await report('514, 300 kB of them', 514, Array.from({ length: 10 }, () => frame(`<14>${'x'.repeat(290)}`).repeat(100)));
await report('514, two counted messages in a line', 514, [`${frame('<14>one')}${frame('<14>two')}\n`]);
{
  // after all of that both ports still work
  const a = await connect(601); const b = await connect();
  a.write(frame('<14>last framed')); b.write('<14>last line\n');
  await settle();
  const all = got.splice(0).map((r) => r.message).sort();
  checked++;
  if (!isDeepStrictEqual(all, ['<14>last framed', '<14>last line'])) failures.push(`after the wrong senders: ${all.length} records, ${JSON.stringify(all.slice(0, 5))}`);
}
{
  // Several lines before an empty one: Fluent Bit 4.2 made 21,165 records of these 21
  const s = await connect();
  s.write(Array.from({ length: 20 }, (_, i) => `<14>line ${i} ${'y'.repeat(90)}\n`).join('') + '\n');
  await sleep(1000);
  s.write('<14>one more\n');
  await sleep(15000);
  await settle();
  const n = got.splice(0).length;
  checked++;
  if (n !== 21) failures.push(`20 lines and an empty line in a packet, then one line: ${n} records`);
  s.destroy();
}

{
  // More senders than the 64 connections Fluent Bit 5.2 takes by default, all of them open
  const many = [];
  for (let i = 0; i < 150; i++) many.push(await connect());
  many.forEach((s, i) => s.write(`<14>sender ${i}\n`));
  await settle();
  const n = new Set(got.splice(0).map((r) => r.message)).size;
  checked++;
  if (n !== 150) failures.push(`150 open connections: messages of ${n} arrived`);
  many.forEach((s) => s.destroy());
}

await stop(fb);
server.close();
for (const f of failures) console.log(`FAIL ${f}`);
console.log(`${checked - failures.length} of ${checked} passed`);
if (failures.length) console.log(fbLog.split('\n').filter((l) => /error|warn/i.test(l)).slice(0, 15).map((l) => l.slice(0, 200)).join('\n'));
process.exit(failures.length ? 1 : 0);
