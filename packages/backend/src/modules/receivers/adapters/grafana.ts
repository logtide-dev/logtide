import { alertGroup } from './alert-group.js';
import type { ReceiverAdapter } from './types.js';

export const grafanaAdapter: ReceiverAdapter = (payload, receiver) => alertGroup('grafana', payload, receiver);
