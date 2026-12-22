import type {
  DetectionEntityType,
  LogInput,
  ReceiverAdapterType,
  ReceiverFieldMapping,
  ReceiverIncidentSettings,
  Severity,
} from '@logtide/shared';
import type { WazuhDetection } from './wazuh.js';

export interface AdapterReceiverInfo {
  id: string;
  name: string;
  adapterType: ReceiverAdapterType;
  fieldMapping: ReceiverFieldMapping | null;
  incidentSettings?: ReceiverIncidentSettings | null;
  /** 'wazuh': alerts from this level up are detections; null = the default. */
  minLevel?: number | null;
  /** When the payload arrived: it can be processed much later. */
  receivedAt?: Date;
}

/** The time of a log whose payload has none. */
export const receivedTime = (receiver: AdapterReceiverInfo): string => (receiver.receivedAt ?? new Date()).toISOString();

export interface ExternalEntity {
  type: DetectionEntityType;
  value: string;
}

/** What a message says about one incident of the source. Text is already cleaned, the link http or https. */
export interface ExternalIncidentMessage {
  /** The same key updates the same incident; it never meets the key of another receiver. */
  key: string;
  status: 'open' | 'resolved';
  severity: Severity;
  title: string;
  description?: string;
  entity?: ExternalEntity;
  link?: string;
  /** When the newest thing now firing started, by the clock of the source. */
  startedAt?: Date;
  occurredAt: Date;
}

export type AdapterResult =
  | { kind: 'logs'; logs: LogInput[]; incidents?: ExternalIncidentMessage[]; detections?: WazuhDetection[] }
  | { kind: 'skipped'; reason: string };

/**
 * A receiver adapter is a pure function turning a raw external payload into
 * zero or more log entries. New adapters plug in via adapters/index.ts and
 * need no changes to the receiver core.
 */
export type ReceiverAdapter = (
  payload: Record<string, unknown>,
  receiver: AdapterReceiverInfo
) => AdapterResult;
