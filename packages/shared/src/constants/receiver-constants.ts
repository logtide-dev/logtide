export const RECEIVER_ADAPTER_TYPES = ['github', 'uptime', 'odoo', 'generic', 'grafana', 'alertmanager', 'wazuh'] as const;
export type ReceiverAdapterType = (typeof RECEIVER_ADAPTER_TYPES)[number];

/** Receivers that can open incidents. */
export const INCIDENT_RECEIVER_TYPES = ['grafana', 'alertmanager', 'generic'] as const;
export const RECEIVER_OUTPUTS = ['logs', 'incidents', 'both'] as const;
export type ReceiverOutput = (typeof RECEIVER_OUTPUTS)[number];
