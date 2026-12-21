/** Queue of deliveries stored as a finished request (URL, headers, payload). */
export const WEBHOOK_DELIVERY_QUEUE = 'webhook-delivery';

/**
 * Queue of deliveries rendered when they are sent. A queue of their own because
 * a worker of an earlier version, still running during a rolling update, would
 * read such a row as a request with no payload.
 */
export const WEBHOOK_RENDERED_QUEUE = 'webhook-delivery-rendered';
