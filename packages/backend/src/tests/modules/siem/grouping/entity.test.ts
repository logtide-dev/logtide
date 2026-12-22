import { describe, it, expect } from 'vitest';
import { addressesInText, parseAddress, parseRange } from '../../../../modules/siem/grouping/address.js';
import { entitiesOf, type EntityContext } from '../../../../modules/siem/grouping/entity.js';
import { campaignKey, groupingKey, isPublicAddressKey } from '../../../../modules/siem/grouping/key.js';

const none: EntityContext = { proxies: [] };
const HASH = '[HASH:0123456789abcdef]';
const log = (metadata: Record<string, unknown>, message = 'hello', service = 'api') => ({ service, message, metadata });
const primary = (metadata: Record<string, unknown>, ctx = none) => entitiesOf(log(metadata), ctx).primary;
const ip = (value: string, isPublicIp = true) => ({ type: 'ip', value, isPublicIp });

describe('parseAddress', () => {
  it.each([
    ['81.2.69.160', '81.2.69.160'],
    [' "81.2.69.160" ', '81.2.69.160'],
    ['81.2.69.160:51234', '81.2.69.160'],
    ['/81.2.69.160:51234', '81.2.69.160'],
    ['81.2.69.160/32', '81.2.69.160'],
    ['2001:DB8:0:0:0:0:0:1', '2001:db8::1'],
    ['[2001:db8::1]:443', '2001:db8::1'],
    ['2001:db8::1/128', '2001:db8::1'],
    ['fe80::1%eth0', 'fe80::1'],
    ['::ffff:81.2.69.160', '81.2.69.160'],
    ['::ffff:5102:45a0', '81.2.69.160'],
    ['[::ffff:81.2.69.160]:80', '81.2.69.160'],
    ['64:ff9b::81.2.69.160', '81.2.69.160'],
    ['for="[2001:db8::1]:47011";proto=https', '2001:db8::1'],
    [HASH, HASH],
    [`${HASH}:443`, HASH],
  ])('%s', (raw, expected) => expect(parseAddress(raw)).toBe(expected));

  it.each(['81.2.***.***', '[REDACTED_IP]', '[REDACTED]', 'web-1', '', '-', '1.2.3', '300.1.1.1', '12:34:56', `x${HASH}`])(
    'not an address: %s',
    (raw) => expect(parseAddress(raw)).toBeNull()
  );
});

describe('parseRange', () => {
  it('reads addresses and ranges, refuses the rest', () => {
    expect(parseRange('10.0.0.0/8')).toEqual({ address: '10.0.0.0', prefix: 8 });
    expect(parseRange('2001:db8::/32')).toEqual({ address: '2001:db8::', prefix: 32 });
    expect(parseRange('81.2.69.160')).toEqual({ address: '81.2.69.160', prefix: 32 });
    for (const bad of ['10.0.0.0/33', '10.0.0.0/a', 'example.com', '10.0.0.0/8/8', '']) expect(parseRange(bad)).toBeNull();
  });
});

describe('addressesInText', () => {
  it.each([
    ['Failed password for root from 81.2.69.160 port 22', ['81.2.69.160']],
    ['client: 81.2.69.160, server: x, upstream: "http://10.0.0.3:80/"', ['81.2.69.160', '10.0.0.3']],
    ['from 81.2.69.160:22 and again 81.2.69.160.', ['81.2.69.160']],
    ['from ::ffff:81.2.69.160 port 22', ['81.2.69.160']],
    ['from 2001:db8::1 port 22', ['2001:db8::1']],
    ['peer [2001:db8::1]:443 closed', ['2001:db8::1']],
    ['at 12:34:56 std::string a::b version 1.2.3.4.5 app/1.2.3.4 v1.2.3.4 aa:bb:cc:dd:ee:ff', []],
    ['from 81.2.***.*** via 2001:db8::1', []],
  ])('%s', (text, expected) => expect(addressesInText(text)).toEqual(expected));

  it('stays fast on hostile texts', () => {
    const started = Date.now();
    addressesInText('1.'.repeat(30_000));
    addressesInText(':'.repeat(60_000));
    addressesInText('a:'.repeat(30_000));
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('entitiesOf', () => {
  it('takes the address from the known fields, in any spelling', () => {
    for (const field of ['client_ip', 'clientIp', 'src_ip', 'remote_addr', 'c-ip', 'sourceIPAddress', 'IpAddress', 'x-forwarded-for']) {
      expect(primary({ [field]: '81.2.69.160' })).toEqual(ip('81.2.69.160'));
    }
    expect(primary({ source: { ip: '81.2.69.160' } })).toEqual(ip('81.2.69.160'));
    expect(primary({ 'source.ip': '81.2.69.160' })).toEqual(ip('81.2.69.160'));
    expect(primary({ attributes: { 'client.address': '81.2.69.160' } })).toEqual(ip('81.2.69.160'));
  });

  it('is one entity however the same address is written', () => {
    const { all } = entitiesOf(
      log({ client_ip: '::ffff:81.2.69.160', remote_addr: '81.2.69.160:5555', 'x-forwarded-for': '81.2.69.160' }),
      none
    );
    expect(all).toEqual([ip('81.2.69.160')]);
  });

  it('reads X-Forwarded-For from the right, skipping proxies and private hops', () => {
    const xff = { 'x-forwarded-for': '6.6.6.6, 81.2.69.160, 9.9.9.9, 10.0.0.4' };
    expect(entitiesOf(log(xff), { ...none, proxies: ['9.9.9.0/24'] }).all).toEqual([ip('81.2.69.160')]);
    expect(entitiesOf(log(xff), none).all).toEqual([ip('9.9.9.9')]);
    expect(primary({ x_forwarded_for: ['81.2.69.160', '10.0.0.4'] })).toEqual(ip('81.2.69.160'));
  });

  it('believes X-Forwarded-For before the headers a proxy only passes on', () => {
    for (const header of ['x_real_ip', 'true_client_ip', 'cf_connecting_ip']) {
      expect(primary({ remote_addr: '10.0.0.1', [header]: '9.9.9.9', x_forwarded_for: '81.2.69.160' })).toEqual(ip('81.2.69.160'));
      expect(primary({ remote_addr: '10.0.0.1', [header]: '81.2.69.160' })).toEqual(ip('81.2.69.160'));
    }
  });

  it('goes on to the next field past a proxy, a private address or loopback', () => {
    const ctx = { ...none, proxies: ['9.9.9.9', '2001:db8:1::/48'] };
    expect(primary({ client_ip: '9.9.9.9', x_forwarded_for: '81.2.69.160' }, ctx)).toEqual(ip('81.2.69.160'));
    expect(primary({ client_ip: '2001:db8:1::5', x_forwarded_for: '81.2.69.160' }, ctx)).toEqual(ip('81.2.69.160'));
    expect(primary({ client_ip: '::ffff:9.9.9.9', user: 'bob' }, ctx)).toMatchObject({ type: 'user' });
    expect(primary({ remote_addr: '10.0.0.4', x_forwarded_for: '81.2.69.160' })).toEqual(ip('81.2.69.160'));
    expect(entitiesOf(log({ client_ip: '127.0.0.1', remote_addr: '::1' }), none).all).toEqual([]);
  });

  it('falls back to private address, user, host and service', () => {
    const everything = { client_ip: '10.0.0.4', username: 'Bob', hostname: 'WEB-1:8080' };
    const { primary: first, all } = entitiesOf(log(everything), none);
    expect(first).toEqual(ip('10.0.0.4', false));
    expect(all).toEqual([ip('10.0.0.4', false), { type: 'user', value: 'bob', isPublicIp: false }, { type: 'host', value: 'web-1', isPublicIp: false }]);
    expect(primary({ username: 'bob', hostname: 'web-1' })).toMatchObject({ type: 'user', value: 'bob' });
    expect(primary({ hostname: 'web-1', user: '-' })).toMatchObject({ type: 'host', value: 'web-1' });
    expect(entitiesOf(log({}), none)).toEqual({ primary: { type: 'service', value: 'api', isPublicIp: false }, all: [] });
  });

  it('uses the message only when it holds exactly one public address', () => {
    const of = (message: string, ctx = none, metadata = {}) => entitiesOf(log(metadata, message), ctx).primary;
    expect(of('login failed from 81.2.69.160')).toEqual(ip('81.2.69.160'));
    expect(of('10.0.0.4 forwarded 81.2.69.160')).toEqual(ip('81.2.69.160'));
    expect(of('from 81.2.69.160 to 5.5.5.5')).toMatchObject({ type: 'service' });
    expect(of('from 81.2.69.160 to 5.5.5.5', { ...none, proxies: ['5.5.5.5'] })).toEqual(ip('81.2.69.160'));
    expect(of('from 81.2.***.*** to 5.5.5.5')).toMatchObject({ type: 'service' });
    expect(of('scan of 5.5.5.5', none, { client_ip: '81.2.69.160' })).toEqual(ip('81.2.69.160'));
    // What a client writes in a request blames nobody once a field says who it is.
    expect(of('GET /?q=9.9.9.9 HTTP/1.1', none, { remote_addr: '10.0.0.5' })).toEqual(ip('10.0.0.5', false));
    expect(of('login failed from 9.9.9.9', none, { user: 'bob', host: 'pc-7' })).toMatchObject({ type: 'user', value: 'bob' });
    // Ingestion adds the host to every log that names one: that is not who did it.
    expect(of('Failed password for root from 81.2.69.160 port 22 ssh2', none, { hostname: 'web-1' })).toEqual(ip('81.2.69.160'));
    expect(of('login failed from 81.2.69.160', none, { user: '-', host: '' })).toEqual(ip('81.2.69.160'));
  });

  it('a second address in a line hides nobody when the writer of the line has a place for the first', () => {
    const of = (message: string, ctx = none) => entitiesOf(log({ hostname: 'web-1' }, message), ctx).primary;
    expect(of('81.2.69.160 - - [22/Dec/2026:10:00:00 +0000] "GET /?x=9.9.9.9 HTTP/1.1" 200 1')).toEqual(ip('81.2.69.160'));
    expect(of('81.2.69.160 - - "GET /?x=9.9.9.9 HTTP/1.1" 200')).toEqual(ip('81.2.69.160'));
    expect(of('81.2.69.160 - - "GET /?x=from 9.9.9.9 port 22')).toEqual(ip('81.2.69.160'));
    expect(of('Failed password for invalid user 9.9.9.9 from 81.2.69.160 port 22 ssh2')).toEqual(ip('81.2.69.160'));
    expect(of('Failed password for invalid user x from 9.9.9.9 port 1 from 81.2.69.160 port 22 ssh2')).toEqual(ip('81.2.69.160'));
    // Only the place of the writer counts, also when it holds a private address or a proxy.
    const time = '[22/Dec/2026:10:00:00 +0000]';
    expect(of(`10.0.0.1 - - ${time} "GET /?q=9.9.9.9 HTTP/1.1" 200 5`)).toEqual(ip('10.0.0.1', false));
    expect(of(`10.0.0.1 - - ${time} "GET /?q=9.9.9.9 HTTP/1.1" 200 5 "-" "9.9.9.9"`)).toEqual(ip('10.0.0.1', false));
    expect(of('Failed password for invalid user 9.9.9.9 from 10.0.0.5 port 22 ssh2')).toEqual(ip('10.0.0.5', false));
    expect(of('5.5.5.5 - - "GET /?x=9.9.9.9 HTTP/1.1" 200', { ...none, proxies: ['5.5.5.5'] })).toMatchObject({ type: 'host' });
    expect(of('127.0.0.1 - - "GET /?x=9.9.9.9 HTTP/1.1" 200')).toMatchObject({ type: 'host' });
    // The usual nginx format behind a proxy: X-Forwarded-For is the last field, read from the right.
    const behind = (forwarded: string, agent = 'curl') => `10.0.0.1 - - ${time} "GET /?q=9.9.9.9 HTTP/1.1" 200 5 "-" "${agent}" "${forwarded}"`;
    expect(of(behind('81.2.69.160'))).toEqual(ip('81.2.69.160'));
    expect(of(behind('9.9.9.9, 81.2.69.160'))).toEqual(ip('81.2.69.160'));
    expect(of(behind('-'))).toEqual(ip('10.0.0.1', false));
    expect(of(behind('-', 'x\\" \\"9.9.9.9'))).toEqual(ip('10.0.0.1', false));
    // Written by a proxy, or in no known place: nobody is blamed.
    expect(of('5.5.5.5 - - "GET /?x=9.9.9.9&y=8.8.8.8 HTTP/1.1" 200', { ...none, proxies: ['5.5.5.5'] })).toMatchObject({ type: 'host' });
    expect(of('9.9.9.9 unreachable from 81.2.69.160')).toMatchObject({ type: 'host' });
  });

  it('ignores hidden values and treats hashed ones as public addresses', () => {
    expect(primary({ client_ip: '81.2.***.***', user: 'b***@example.com' })).toMatchObject({ type: 'service' });
    expect(primary({ client_ip: '[REDACTED_IP]', hostname: 'web-1' })).toMatchObject({ type: 'host' });
    expect(primary({ client_ip: HASH })).toEqual(ip(HASH));
    expect(primary({ client_ip: HASH, x_forwarded_for: '81.2.69.160' }, { ...none, proxies: [HASH] })).toEqual(ip('81.2.69.160'));
    expect(primary({ user: HASH })).toEqual({ type: 'user', value: HASH, isPublicIp: false });
  });

  it('reads what a mapping adds, the aliased names before the others', () => {
    const metadata = { visitor: '81.2.69.160', client_ip: '9.9.9.9' };
    const view = { ...metadata, 'c-ip': '81.2.69.160' };
    expect(primary(metadata)).toEqual(ip('9.9.9.9'));
    expect(primary(metadata, { ...none, mapped: { view, names: ['c-ip'] } })).toEqual(ip('81.2.69.160'));
    // A proxy stays nobody, under whatever name.
    expect(primary(metadata, { proxies: ['81.2.69.160'], mapped: { view, names: ['c-ip'] } })).toEqual(ip('9.9.9.9'));
    // Names that say nothing about people are left alone.
    expect(primary({}, { ...none, mapped: { view: { 'cs-host': 'shop' }, names: ['cs-host'] } })).toMatchObject({ type: 'service' });
  });

  it('bounds what a client can send', () => {
    const { primary: p } = entitiesOf(log({ user: `x\u0000\ud800${'a'.repeat(5_000)}` }), none);
    expect(p.value.length).toBeLessThanOrEqual(256);
    expect(p.value).not.toContain('\u0000');
    expect(p.value.isWellFormed()).toBe(true);
    const many = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`k${i}`, 'v']));
    expect(entitiesOf(log(many), none).all).toEqual([]);
  });
});

describe('grouping keys', () => {
  const user = { type: 'user' as const, value: 'bob', isPublicIp: false };
  it('joins rules on a public address only', () => {
    const attacker = { type: 'ip' as const, value: '81.2.69.160', isPublicIp: true };
    expect(groupingKey(attacker, 'r1')).toBe(groupingKey(attacker, 'r2'));
    expect(groupingKey(user, 'r1')).not.toBe(groupingKey(user, 'r2'));
    expect(groupingKey({ ...user, type: 'host' }, 'r1')).not.toBe(groupingKey(user, 'r1'));
    expect(isPublicAddressKey(groupingKey(attacker, 'r1'))).toBe(true);
    expect(isPublicAddressKey(campaignKey('r1'))).toBe(false);
  });
  it('keeps long values short and distinct', () => {
    const long = (c: string) => groupingKey({ ...user, value: c.repeat(256) }, 'r1');
    expect(long('a').length).toBeLessThan(120);
    expect(long('a')).not.toBe(long('b'));
  });
});
