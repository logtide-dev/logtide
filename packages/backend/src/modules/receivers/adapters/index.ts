import type { ReceiverAdapterType } from '@logtide/shared';
import type { ReceiverAdapter } from './types.js';
import { genericAdapter } from './generic.js';
import { githubAdapter } from './github.js';
import { uptimeAdapter } from './uptime.js';
import { odooAdapter } from './odoo.js';
import { grafanaAdapter } from './grafana.js';
import { alertmanagerAdapter } from './alertmanager.js';
import { genericIncident } from './incident-generic.js';
import { wazuhAdapter } from './wazuh.js';

/** 'generic' with a mapping for incidents: the same logs, plus the incident the message stands for. */
const genericWithIncidents: ReceiverAdapter = (payload, receiver) => {
  const result = genericAdapter(payload, receiver);
  const mapping = receiver.incidentSettings?.mapping;
  if (!mapping || result.kind !== 'logs') return result;
  const incident = genericIncident(payload, mapping, receiver);
  if (!('missing' in incident)) return { ...result, incidents: [incident] };
  // A receiver that only opens incidents has to say why it did nothing.
  return receiver.incidentSettings!.output === 'incidents' ? { kind: 'skipped', reason: incident.missing } : result;
};

/** What the settings of the receiver keep of what its template made. */
function withOutput(adapter: ReceiverAdapter): ReceiverAdapter {
  return (payload, receiver) => {
    const result = adapter(payload, receiver);
    if (result.kind !== 'logs') return result;
    const output = receiver.incidentSettings?.output ?? 'logs';
    return {
      kind: 'logs',
      logs: output === 'incidents' ? [] : result.logs,
      ...(output !== 'logs' && result.incidents && { incidents: result.incidents }),
    };
  };
}

const ADAPTERS: Record<ReceiverAdapterType, ReceiverAdapter> = {
  generic: withOutput(genericWithIncidents),
  github: githubAdapter,
  uptime: uptimeAdapter,
  odoo: odooAdapter,
  grafana: withOutput(grafanaAdapter),
  alertmanager: withOutput(alertmanagerAdapter),
  wazuh: (payload, receiver) => wazuhAdapter(payload, receiver, { minLevel: receiver.minLevel ?? undefined }),
};

export function getAdapter(type: ReceiverAdapterType): ReceiverAdapter {
  const adapter = ADAPTERS[type];
  if (!adapter) throw new Error(`No adapter registered for type "${type}"`);
  return adapter;
}

export type { AdapterReceiverInfo, AdapterResult, ExternalIncidentMessage, ReceiverAdapter } from './types.js';
