import type { ReceiverAdapterType, ReceiverIncidentSettings } from '$lib/api/receivers';

export interface ReceiverChoices {
  incidentSettings: ReceiverIncidentSettings | null;
  /** 'wazuh' only. */
  minLevel: number | null;
  /** Something required is missing: not to be saved. */
  incomplete: boolean;
}

/** Types with something to change after they are created. */
export const hasReceiverOptions = (type: ReceiverAdapterType) =>
  ['grafana', 'alertmanager', 'generic', 'wazuh'].includes(type);
