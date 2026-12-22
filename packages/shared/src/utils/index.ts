import { LOG_LEVELS, type LogLevel } from '../constants/log-constants.js';

export function formatTimestamp(date: Date): string {
  return date.toISOString();
}

export function isValidLogLevel(level: string): level is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(level);
}

// Re-export utility modules
export * from './datetime.js';
export * from './discord-webhook.js';
export * from './slack-webhook.js';
export * from './teams-webhook.js';
export * from './webhook-flavor.js';
export * from './metadata-path.js';
export * from './mitre.js';
export * from './severity.js';
export * from './rule-author.js';
export * from './time-buckets.js';
export * from './trace-tree.js';
export * from './trace-analysis.js';
export * from './calendar.js';
export * from './outgoing.js';
