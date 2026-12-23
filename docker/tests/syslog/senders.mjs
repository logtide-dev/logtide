// The real rsyslog and syslog-ng against the Fluent Bit files of docker/, set up as on the syslog page
// of the documentation. See run.sh. What it checks:
// - each format and framing arrives once, with its fields;
// - Fluent Bit stops for a minute while the senders go on, two of them restarted meanwhile;
// - LogTide stops for a minute while Fluent Bit goes on (two more of them, on other ports).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';

const OUTAGE = Number(process.env.OUTAGE_SECONDS || 60) * 1000;
const ZONE = 'Europe/Rome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const began = Date.now();
const say = (text) => console.log(`${String(Math.round((Date.now() - began) / 1000)).padStart(4)}s ${text}`);
const failures = [];
const expect = (ok, text) => { say(`${ok ? 'ok  ' : 'FAIL'} ${text}`); if (!ok) failures.push(text); };

// ---- LogTide and Fluent Bit, three times: the usual ports, 1000 higher, and 2000 higher
// with the three attempts of the configuration up to 1.9
function logtide(port) {
  const got = new Map();
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      for (const l of body.split('\n')) {
        if (!l.trim()) continue;
        const r = JSON.parse(l);
        const key = /#(\w+-\d+)#/.exec(r.message)?.[1] ?? `? ${r.message.slice(0, 80)}`;
        got.set(key, [...(got.get(key) ?? []), r]);
      }
      res.end('{}');
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  const up = () => new Promise((r) => server.listen(port, '127.0.0.1', r));
  const down = () => new Promise((r) => { server.close(r); for (const s of sockets) s.destroy(); });
  return { got, up, down };
}

const logs = {};
function run(name, cmd, args, env) {
  const p = spawn(cmd, args, { env: { ...process.env, ...env } });
  logs[name] ??= '';
  p.stdout.on('data', (d) => (logs[name] += d));
  p.stderr.on('data', (d) => (logs[name] += d));
  p.gone = new Promise((r) => p.on('exit', r));
  return p;
}
const connect = (port) => new Promise((resolve, reject) => {
  const s = net.connect(port, '127.0.0.1', () => { s.on('error', () => {}); resolve(s); });
  s.setNoDelay(true);
  s.once('error', reject);
});
async function listening(port, name) {
  for (let i = 0; ; i++) {
    try { (await connect(port)).destroy(); return; } catch { if (i > 100) throw new Error(`${name} does not listen on ${port}\n${logs[name]?.slice(-3000)}`); await sleep(100); }
  }
}
const stop = async (p) => { const at = Date.now(); p.kill('SIGTERM'); await p.gone; return Math.round((Date.now() - at) / 100) / 10; };

const conf = '/fluent-bit/etc/fluent-bit.conf';
const shifted = (by) => fs.readFileSync(conf, 'utf8').replace(/^( *Port +)(514|601|8080)$/gm, (_, k, p) => k + (Number(p) + by));
fs.writeFileSync('/fluent-bit/etc/second.conf', shifted(1000));
fs.writeFileSync('/fluent-bit/etc/third.conf', shifted(2000).replace(/^ *scheduler.*$/gm, '').replace(/^( *Retry_Limit +).*$/gm, '$13'));
const fluentBit = async (file, port) => {
  const name = file === conf ? 'fluent-bit' : file;
  const p = run(name, '/fluent-bit/bin/fluent-bit', ['-c', file], { LOGTIDE_API_HOST: '127.0.0.1', LOGTIDE_API_KEY: 'lp_test', TZ: ZONE, SYSLOG_TZ_OFFSET: '' });
  await listening(port, name);
  await listening(port + 87, name);
  return p;
};

// ---- the senders. The programs of the host are played over TCP, a port for each configuration
const queue = (name) => `queue.type="LinkedList" queue.filename="${name}" queue.maxDiskSpace="1g"
       queue.saveOnShutdown="on" action.resumeRetryCount="-1"`;
const forward = (port, more) => `action(type="omfwd" target="127.0.0.1" port="${port}" protocol="tcp" ${more})`;
const modern = 'template="RSYSLOG_SyslogProtocol23Format"';
const bsd = 'template="RSYSLOG_TraditionalForwardFormat"';
const octets = 'TCP_Framing="octet-counted"';
const rsyslogConf = (dir, actions) => `global(workDirectory="${dir}")
module(load="imtcp")
${Object.entries(actions).map(([name, a], i) => `ruleset(name="${name}") {
  ${a}
}
input(type="imtcp" address="127.0.0.1" port="${(dir.endsWith('two') ? 7100 : 7000) + i}" ruleset="${name}")`).join('\n')}
`;
const one = {
  RsyslogModern: `*.* ${forward(514, `${modern} ${queue('modern')}`)}`,
  RsyslogBsd: `*.* ${forward(514, bsd)}`,
  RsyslogDefault: '*.* @@127.0.0.1:514',
  RsyslogOctet601: `*.* ${forward(601, `${modern} ${octets}`)}`,
  RsyslogBsdOctet601: `*.* ${forward(601, `${bsd} ${octets}`)}`,
  RsyslogOctet514: `*.* ${forward(514, `${modern} ${octets}`)}`,
  RsyslogBsdOctet514: `*.* ${forward(514, `${bsd} ${octets}`)}`,
  RsyslogAuthOnly: `auth,authpriv.* ${forward(514, `${modern} ${queue('auth')}`)}`,
  QueueRsyslog: `*.* ${forward(514, `${modern} ${queue('logtide-forward')}`)}`,
  PlainRsyslog: '*.* @@127.0.0.1:514',
};
const two = { QueueRsyslogRestarted: `*.* ${forward(514, `${modern} ${queue('logtide-forward')}`)}` };

const diskBuffer = 'disk-buffer(reliable(yes) disk-buf-size(1073741824) dir("/tmp/ng/buffer"))';
const ng = {
  NgNetwork: 'network("127.0.0.1" port(514) transport("tcp") flags(syslog-protocol) persist-name("a"))',
  NgBsd: 'network("127.0.0.1" port(514) transport("tcp") persist-name("b"))',
  NgFramed601: 'syslog("127.0.0.1" port(601) transport("tcp") persist-name("c"))',
  NgFramed514: 'syslog("127.0.0.1" port(514) transport("tcp") persist-name("d"))',
  QueueNgRestarted: `network("127.0.0.1" port(514) transport("tcp") flags(syslog-protocol) persist-name("q") ${diskBuffer})`,
  PlainNgRestarted: 'network("127.0.0.1" port(514) transport("tcp") flags(syslog-protocol) persist-name("p"))',
};
const ngConf = `@version: 4.8
options { time-reopen(10); keep-hostname(yes); };
${Object.entries(ng).map(([name, d], i) => `source s_${name} { syslog(ip(127.0.0.1) port(${7200 + i}) transport("tcp")); };
destination d_${name} { ${d}; };
log { source(s_${name}); destination(d_${name}); };`).join('\n')}
`;
const port = {};
Object.keys(one).forEach((n, i) => (port[n] = 7000 + i));
Object.keys(two).forEach((n, i) => (port[n] = 7100 + i));
Object.keys(ng).forEach((n, i) => (port[n] = 7200 + i));

for (const d of ['/tmp/one', '/tmp/two', '/tmp/ng/buffer']) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync('/tmp/one.conf', rsyslogConf('/tmp/one', one));
fs.writeFileSync('/tmp/two.conf', rsyslogConf('/tmp/two', two));
fs.writeFileSync('/tmp/ng.conf', ngConf);
const rsyslog = async (n) => {
  const p = run(`rsyslog ${n}`, '/usr/sbin/rsyslogd', ['-n', '-f', `/tmp/${n}.conf`, '-i', `/tmp/${n}.pid`], { TZ: ZONE });
  await listening(n === 'one' ? 7000 : 7100, `rsyslog ${n}`);
  return p;
};
const syslogNg = async () => {
  const p = run('syslog-ng', '/usr/sbin/syslog-ng', ['-F', '--no-caps', '-f', '/tmp/ng.conf', '-R', '/tmp/ng/persist', '-p', '/tmp/ng/pid', '-c', '/tmp/ng/ctl'], { TZ: ZONE });
  await listening(7200, 'syslog-ng');
  return p;
};

// The time in the zone of the host, with its offset
function local(date) {
  const wall = new Date(Math.floor(date / 1000) * 1000);
  const f = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(wall).map((p) => [p.type, p.value]));
  const text = `${f.year}-${f.month}-${f.day}T${f.hour}:${f.minute}:${f.second}`;
  const hours = (Date.parse(`${text}Z`) - wall) / 3600_000;
  return `${text}+0${hours}:00`;
}
const SD = '[ex@1 a="1" b="x\\]y"]';
const line = (label, n, pri = 14, text = '') => `<${pri}>1 ${local(Date.now())} web01 shop 42 ID7 ${SD} ${text}order: #${label}-${n}# paid`;
const wire = (label, l) => (label in ng ? `${Buffer.byteLength(l)} ${l}` : `${l}\n`);

// ---- one: formats
const main = logtide(8080); const second = logtide(9080); const third = logtide(10080);
for (const l of [main, second, third]) await l.up();
let fb = await fluentBit(conf, 514);
const others = [await fluentBit('/fluent-bit/etc/second.conf', 1514), await fluentBit('/fluent-bit/etc/third.conf', 2514)];
const r1 = await rsyslog('one'); let r2 = await rsyslog('two'); let n1 = await syslogNg();
say('all started');

const N = 20;
const formats = [...Object.keys(one), ...Object.keys(ng)].filter((n) => !/^(Queue|Plain)/.test(n));
const sentAt = Date.now();
for (const name of formats) {
  const s = await connect(port[name]);
  for (let i = 0; i < N; i++) s.write(wire(name, line(name, i, name === 'RsyslogAuthOnly' && i % 2 ? 38 : 14)));
  if (name === 'NgFramed601') s.write(wire(name, line(name, N, 14, 'first\n\nthird ')));
  s.end();
}
await sleep(6000);
for (const name of formats) {
  const records = [...main.got].filter(([k]) => k.startsWith(`${name}-`));
  const twice = records.filter(([, r]) => r.length > 1).length;
  const r = records[0]?.[1][0];
  say(`     ${name}: ${records.length} of ${N}, ${twice} twice, ${JSON.stringify(r)?.slice(0, 260)}`);
  if (/514$/.test(name)) continue; // the wrong port: test.mjs has the cases that must work, this only reports
  const sd = /Bsd|Default/.test(name) ? undefined : SD;
  expect(records.length === (name === 'RsyslogAuthOnly' ? N / 2 : name === 'NgFramed601' ? N + 1 : N) && !twice, `${name} arrives once`);
  expect(r && r.service === 'shop' && r.hostname === 'web01' && r.metadata?.procid === '42' && (r.metadata?.structured_data === sd || (sd && name.startsWith('Ng') && /^\[ex@1 .*a="1"/.test(r.metadata?.structured_data)))
    && r.message === `order: #${records[0][0]}# paid` && Math.abs(Date.parse(r.time) - sentAt) < 5000, `${name} has its fields and its time`);
}
expect(main.got.get(`NgFramed601-${N}`)?.[0].message === `first\n\nthird order: #NgFramed601-${N}# paid`, 'line breaks kept on port 601');
const strange = [...main.got.keys()].filter((k) => k.startsWith('?'));
expect(!strange.length, `nothing else arrived ${JSON.stringify(strange.slice(0, 3))}`);

// ---- two: outages, 50 messages a second each
const streams = {};
function stream(name, to) {
  const st = (streams[name] = { sent: 0, waiting: [], socket: null, on: true });
  st.connect = async () => { st.socket = await connect(to); for (const l of st.waiting.splice(0)) st.socket.write(l); };
  st.pause = async () => { const s = st.socket; st.socket = null; await new Promise((r) => { s.on('close', r); s.end(); setTimeout(r, 1500); }); };
  st.timer = setInterval(() => {
    const l = wire(name, line(name, st.sent++));
    if (st.socket) st.socket.write(l); else st.waiting.push(l);
  }, 20);
  return st.connect();
}
const outage = ['QueueRsyslog', 'PlainRsyslog', 'QueueRsyslogRestarted', 'QueueNgRestarted', 'PlainNgRestarted'];
for (const name of outage) await stream(name, port[name]);
await stream('LogTideAway', 1514);
await stream('LogTideAwayThreeAttempts', 2514);
await sleep(8000);
const took = stop(fb);
await Promise.all([second.down(), third.down()]);
say('Fluent Bit told to stop, LogTide of the other two stopped');
say(`Fluent Bit gone after ${await took} s`);
const down = Date.now();
await sleep(OUTAGE / 3);
for (const n of outage.slice(2)) await streams[n].pause();
await sleep(500);
say(`rsyslog two and syslog-ng stopped in ${await Promise.all([stop(r2), stop(n1)])} s; queue files: ${JSON.stringify([fs.readdirSync('/tmp/one'), fs.readdirSync('/tmp/two'), fs.readdirSync('/tmp/ng/buffer')])}`);
await sleep(2000);
[r2, n1] = await Promise.all([rsyslog('two'), syslogNg()]);
for (const n of outage.slice(2)) await streams[n].connect();
await sleep(Math.max(0, OUTAGE - (Date.now() - down)));
fb = await fluentBit(conf, 514);
await Promise.all([second.up(), third.up()]);
say('all back');
await sleep(8000);
for (const s of Object.values(streams)) clearInterval(s.timer);

const count = (name) => {
  const { got } = { LogTideAway: second, LogTideAwayThreeAttempts: third }[name] ?? main;
  let arrived = 0; let doubled = 0; const missing = [];
  for (let i = 0; i < streams[name].sent; i++) {
    const n = got.get(`${name}-${i}`)?.length ?? 0;
    if (n) arrived++; else missing.push(i);
    if (n > 1) doubled += n - 1;
  }
  return { sent: streams[name].sent, arrived, lost: missing.length, doubled, missing: missing.length ? `${missing[0]} to ${missing.at(-1)}` : '-' };
};
// rsyslog waits 30 seconds between attempts, syslog-ng here 10, Fluent Bit up to 30
for (let still = 0, total = -1; still < 15 && Date.now() - began < 360_000; still++) {
  await sleep(3000);
  const now = main.got.size + second.got.size + third.got.size;
  if (now !== total) { total = now; still = 0; }
}
const result = Object.fromEntries(Object.keys(streams).map((n) => [n, count(n)]));
for (const [n, r] of Object.entries(result)) say(`     ${n}: ${JSON.stringify(r)}`);
// What is on the wire when the connection breaks is lost: plain TCP has no receipt
for (const n of ['QueueRsyslog', 'QueueRsyslogRestarted', 'QueueNgRestarted']) {
  expect(result[n].arrived >= result[n].sent - Number(process.env.ALLOWED_LOSS || 100), `${n}: at most ${process.env.ALLOWED_LOSS || 100} lost`);
}
expect(result.PlainRsyslog.lost > result.QueueRsyslog.lost, 'without a queue rsyslog loses the outage');
expect(result.LogTideAway.lost === 0, 'LogTide away for a minute: Fluent Bit keeps the messages');

for (const p of [fb, ...others, r1, r2, n1]) p.kill('SIGKILL');
for (const [n, l] of Object.entries(logs)) {
  const lines = l.split('\n').filter((x) => /warn|error|exceed|debug.*syslog|deprecat|suspend/i.test(x)).map((x) => x.slice(0, 230));
  console.log(`== ${n}: ${lines.length} lines\n${[...lines.slice(0, 4), '...', ...lines.slice(-4)].join('\n')}`);
}
console.log(failures.length ? `${failures.length} FAILED\n${failures.join('\n')}` : 'all passed');
process.exit(failures.length ? 1 : 0);
