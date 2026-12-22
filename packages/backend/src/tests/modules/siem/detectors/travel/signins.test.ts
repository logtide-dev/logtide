// Real log lines: OpenSSH's "Accepted" messages and the ConsoleLogin records of
// the AWS documentation.
import { describe, it, expect } from 'vitest';
import { expandGrok } from '../../../../../modules/log-pipeline/parsers/grok-engine.js';
import { readFileSync } from 'node:fs';
import { parsePipelineYaml } from '../../../../../modules/log-pipeline/yaml.js';
import { SIGN_IN_DEFINITIONS, SSHD_PATTERN } from '../../../../../modules/siem/detectors/travel/definitions.js';
import { signInReader, type PlaceLookup, type SignInLog } from '../../../../../modules/siem/detectors/travel/signins.js';
import { signInSourceSchema, travelConfigSchema } from '../../../../../modules/siem/detectors/travel/config.js';

const [sshd, cloudtrail] = SIGN_IN_DEFINITIONS;
const regex = new RegExp(expandGrok(SSHD_PATTERN).source);
const fields = (message: string) => ({ ...regex.exec(message)?.groups });

const lookup: PlaceLookup = () => ({ city: 'Milan', countryCode: 'IT', latitude: 45.46, longitude: 9.19, accuracy: 20 });
const log = (message: string, metadata: Record<string, unknown>): SignInLog => ({
  id: 'a',
  service: 'sshd',
  level: 'info',
  message,
  metadata,
  time: '2026-03-02T09:00:00Z',
});

describe('sshd', () => {
  it.each([
    ['Accepted password for root from 81.2.69.1 port 51234 ssh2', 'root', '81.2.69.1'],
    ['Accepted publickey for ubuntu from 2001:db8::1 port 52000 ssh2: ED25519 SHA256:x3Kf', 'ubuntu', '2001:db8::1'],
    ['Accepted keyboard-interactive/pam for mario from 81.2.69.1 port 4022 ssh2', 'mario', '81.2.69.1'],
    ['Accepted gssapi-with-mic for mario@ACME.COM from 81.2.69.1 port 4022 ssh2', 'mario@ACME.COM', '81.2.69.1'],
    ['Mar  2 09:00:00 web-1 sshd[1203]: Accepted password for mario from 81.2.69.1 port 22 ssh2', 'mario', '81.2.69.1'],
    ['2026-03-02T09:00:00+01:00 web-1 sshd-session[88]: Accepted publickey for deploy from 81.2.69.1 port 1 ssh2', 'deploy', '81.2.69.1'],
  ])('reads %s', (line, user, ip) => {
    expect(fields(line)).toMatchObject({ ssh_user: user, ssh_ip: ip });
  });

  it.each([
    'Failed password for root from 81.2.69.1 port 51234 ssh2',
    'Invalid user Accepted password for root from 8.8.8.8 port 1 from 81.2.69.1 port 2',
    'Mar  2 09:00:00 web-1 sshd[1]: Invalid user x sshd[2]: Accepted password for root from 8.8.8.8 port 1 from 81.2.69.1 port 2',
    'sudo: Accepted password for root from 8.8.8.8 port 1',
  ])('does not take %s for a sign-in', (line) => {
    expect(regex.test(line)).toBe(false);
  });

  it('ships the same pipeline as a file to import', () => {
    const yaml = readFileSync(new URL('../../../../../../../../integrations/sshd/pipeline.yaml', import.meta.url), 'utf8');
    expect(parsePipelineYaml(yaml).steps).toEqual(sshd.pipeline);
  });

  it('gives a sign-in from the fields of the pipeline', () => {
    const line = 'Accepted password for Mario from 81.2.69.1 port 22 ssh2';
    const read = signInReader([signInSourceSchema.parse(sshd.source)], lookup);
    expect(read(log(line, fields(line)), 0)).toMatchObject({
      userKey: 'Mario',
      ip: '81.2.69.1',
      place: { city: 'Milan', countryCode: 'IT', accuracyKm: 20 },
    });
    // Without the pipeline there is no ssh_ip and the log is not a sign-in.
    expect(read(log(line, {}), 0)).toBeNull();
  });
});

const iam = {
  eventVersion: '1.08',
  userIdentity: {
    type: 'IAMUser',
    principalId: 'EXAMPLE6E4XEGITWATV6R',
    arn: 'arn:aws:iam::999999999999:user/Anaya',
    accountId: '999999999999',
    userName: 'Anaya',
  },
  eventTime: '2023-07-19T21:44:40Z',
  eventSource: 'signin.amazonaws.com',
  eventName: 'ConsoleLogin',
  sourceIPAddress: '81.2.69.1',
  requestParameters: null,
  responseElements: { ConsoleLogin: 'Success' },
};
const root = {
  ...iam,
  userIdentity: { type: 'Root', principalId: '111122223333', arn: 'arn:aws:iam::111122223333:root', accessKeyId: '' },
};
const assumed = {
  ...iam,
  userIdentity: {
    type: 'AssumedRole',
    arn: 'arn:aws:sts::123456789012:assumed-role/RoleName/JohnDoe',
    sessionContext: { sessionIssuer: { type: 'Role', userName: 'RoleName' } },
  },
};
const failed = {
  ...iam,
  userIdentity: { type: 'IAMUser', accountId: '123456789012', userName: 'Paulo' },
  errorMessage: 'Failed authentication',
  responseElements: { ConsoleLogin: 'Failure' },
};

describe('CloudTrail', () => {
  const read = signInReader([signInSourceSchema.parse(cloudtrail.source)], lookup);
  const of = (record: object) => read(log(JSON.stringify(record), record as Record<string, unknown>), 0);

  it.each([
    [iam, 'arn:aws:iam::999999999999:user/anaya'],
    [root, 'arn:aws:iam::111122223333:root'],
    [assumed, 'arn:aws:sts::123456789012:assumed-role/rolename/johndoe'],
  ])('reads a successful sign-in', (record, key) => {
    expect(of(record)).toMatchObject({ ip: '81.2.69.1', userKey: expect.any(String) });
    expect((of(record) as { userKey: string }).userKey.toLowerCase()).toBe(key);
  });

  it('skips a failed one and a call of an AWS service', () => {
    expect(of(failed)).toBeNull();
    expect(read(log('x', { ...iam, sourceIPAddress: 'signin.amazonaws.com' }), 0)).toBe('no_place');
  });
});

describe('masked values', () => {
  const read = signInReader([signInSourceSchema.parse(sshd.source)], () => null);
  const saved = { city: 'Milan', countryCode: 'IT', latitude: 45.46, longitude: 9.19, accuracy: 20 };
  const of = (metadata: Record<string, unknown>) => read(log('Accepted password', metadata), 0);

  it('uses the place the pipeline saved when the address is hidden', () => {
    expect(of({ ssh_user: 'mario', ssh_ip: '[REDACTED_IPV4]', ssh_geo: saved })).toMatchObject({
      ip: null,
      place: { city: 'Milan' },
    });
    expect(of({ ssh_user: 'mario', ssh_ip: '[HASH:0123456789abcdef]', ssh_geo: saved })).toMatchObject({
      ip: '[HASH:0123456789abcdef]',
    });
    expect(of({ ssh_user: 'mario', ssh_ip: '[REDACTED]' })).toBe('no_place');
  });

  it('judges a hashed user and not a redacted one', () => {
    const base = { ssh_ip: '81.2.69.1', ssh_geo: saved };
    expect(of({ ...base, ssh_user: '[HASH:0123456789abcdef]' })).toMatchObject({ userKey: '[HASH:0123456789abcdef]' });
    for (const user of ['[REDACTED]', '[REDACTED_EMAIL]', 'm***@acme.com', 'x [HASH:0123456789abcdef]']) {
      expect(of({ ...base, ssh_user: user })).toBe('no_user');
    }
  });
});

describe('configuration', () => {
  it('fills the defaults and refuses a search that does not parse or a bad range', () => {
    const config = travelConfigSchema.parse({ signIns: [sshd.source] });
    expect([config.maxSpeedKmh, config.minDistanceKm, config.excludedUsers]).toEqual([900, 500, []]);
    expect(travelConfigSchema.safeParse({ signIns: [{ ...sshd.source, query: '"unclosed' }] }).success).toBe(false);
    expect(travelConfigSchema.safeParse({ signIns: [sshd.source], vpnRanges: ['nope'] }).success).toBe(false);
    expect(travelConfigSchema.safeParse({ signIns: [] }).success).toBe(false);
  });
});
