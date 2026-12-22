import { alertGroup } from './alert-group.js';
import type { ReceiverAdapter } from './types.js';

export const alertmanagerAdapter: ReceiverAdapter = (payload, receiver) => alertGroup('alertmanager', payload, receiver);
