/** Ready made sources of sign-ins, with the pipeline that gives their fields. */
import type { PipelineStep } from '../../../log-pipeline/types.js';
import type { SignInSource } from './config.js';

export interface SignInDefinition {
  id: 'sshd' | 'cloudtrail';
  name: string;
  description: string;
  source: SignInSource;
  /** Steps of a log pipeline the logs need first. */
  pipeline: PipelineStep[];
}

/**
 * OpenSSH as a bare message, after a syslog header (RFC 3164, ISO time or
 * RFC 5424), or as a journald record in JSON. Anchored at the start: a user
 * name in a failed attempt is chosen by the attacker and must not read as a
 * successful one, and inside JSON it cannot write an unescaped quote.
 */
export const SSHD_PATTERN =
  '^(?:[^\\[\\]]{0,200}?sshd(?:-session)?\\[\\d+\\]: ' +
  '|<\\d{1,3}>1 [^ \\[\\]]+ [^ \\[\\]]+ sshd(?:-session)? \\S+ \\S+ (?:-|(?:\\[[^\\]]*\\])+) ' +
  '|\\{(?=.{0,4000}?"SYSLOG_IDENTIFIER" ?: ?"sshd(?:-session)?").{0,4000}?"MESSAGE" ?: ?"' +
  ')?Accepted %{NOTSPACE:ssh_method} for %{NOTSPACE:ssh_user} from %{NOTSPACE:ssh_ip} port %{INT:ssh_port}';

export const SIGN_IN_DEFINITIONS: SignInDefinition[] = [
  {
    id: 'sshd',
    name: 'SSH sign-ins (sshd)',
    description: 'Accepted logins of OpenSSH servers, sent as syslog messages.',
    source: {
      name: 'sshd',
      query: '"Accepted" ssh_ip:*',
      userFields: ['ssh_user'],
      ipFields: ['ssh_ip'],
      geoField: 'ssh_geo',
    },
    pipeline: [
      { type: 'grok', source: 'message', pattern: SSHD_PATTERN },
      { type: 'geoip', field: 'ssh_ip', target: 'ssh_geo' },
    ],
  },
  {
    id: 'cloudtrail',
    name: 'AWS console sign-ins (CloudTrail)',
    description: 'Successful ConsoleLogin records of CloudTrail, sent as JSON.',
    source: {
      name: 'CloudTrail',
      query: 'eventName:ConsoleLogin responseElements.ConsoleLogin:Success',
      // The ARN names one identity. The same IAM user name can exist in two accounts.
      userFields: ['userIdentity.arn', 'userIdentity.userName'],
      ipFields: ['sourceIPAddress'],
      geoField: 'geo',
    },
    pipeline: [
      { type: 'parser', parser: 'json' },
      { type: 'geoip', field: 'sourceIPAddress', target: 'geo' },
    ],
  },
];
