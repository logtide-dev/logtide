import { createHash } from 'node:crypto';
import type { DetectionEntity } from './entity.js';

const PUBLIC_PREFIX = 'ip:';
const CAMPAIGN_PREFIX = 'campaign:';
/** Longer values are hashed: an index entry has a size limit and names come from the client. */
const MAX_VALUE = 200;

function keyValue(value: string): string {
  return value.length <= MAX_VALUE ? value : `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

/**
 * Detections with the same key belong to the same incident. A public address
 * is the attacker, whatever the rule. Anything else (a private address, a
 * user, a host, the service) is often a proxy or the victim, so there the key
 * holds the rule too.
 */
export function groupingKey(e: DetectionEntity, ruleId: string): string {
  return e.isPublicIp ? `${PUBLIC_PREFIX}${keyValue(e.value)}` : `rule:${ruleId}:${e.type}:${keyValue(e.value)}`;
}

/** Key of the incident the risk score of an entity feeds. */
export function riskKey(type: string, value: string): string {
  return `risk:${type}:${keyValue(value)}`;
}

/** Key rule grouping gives a public address, whatever the rule. */
export function publicAddressKey(value: string): string {
  return `${PUBLIC_PREFIX}${keyValue(value)}`;
}

/** Key of the incident that collects one rule firing from many addresses. */
export function campaignKey(ruleId: string): string {
  return `${CAMPAIGN_PREFIX}${ruleId}`;
}

export function isPublicAddressKey(key: string | null): boolean {
  return key !== null && key.startsWith(PUBLIC_PREFIX);
}

/** Id of the rule of a campaign key, null for any other key. */
export function ruleOfCampaign(key: string): string | null {
  return key.startsWith(CAMPAIGN_PREFIX) ? key.slice(CAMPAIGN_PREFIX.length) : null;
}

export function isCampaignKey(key: string): boolean {
  return key.startsWith(CAMPAIGN_PREFIX);
}
