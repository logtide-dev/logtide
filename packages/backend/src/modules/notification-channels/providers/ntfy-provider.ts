/** ntfy, publishing as JSON: https://docs.ntfy.sh/publish/#publish-as-json */
import type { NtfyChannelConfig } from '@logtide/shared';
import type { ChannelMessage } from '../../webhooks/types.js';
import type { RegisteredProvider } from './messaging-provider.js';
import { JSON_HEADERS, messageText, parseJson, truncateBytes } from './message-text.js';

const TITLE_MAX_BYTES = 1024;
/** Above this the server turns the message into an attachment. */
const MESSAGE_MAX_BYTES = 4096;
/** A JSON request above twice the message limit is refused: escapes count. */
const REQUEST_MAX_BYTES = 2 * MESSAGE_MAX_BYTES;

function priorityOf(message: ChannelMessage): number {
  if (message.action === 'resolve') return 3;
  switch (message.severity) {
    case 'critical':
      return 5;
    case 'high':
      return 4;
    case 'low':
    case 'informational':
      return 2;
    default:
      return 3;
  }
}

/** An http(s) base address with nothing secret in it: no credentials, no query. */
function isServerUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export const ntfyProvider: RegisteredProvider = {
  isValid(config: Partial<NtfyChannelConfig>) {
    return (
      isServerUrl(config.serverUrl ?? '') &&
      /^[-_A-Za-z0-9]{1,64}$/.test(config.topic ?? '') &&
      (!config.token || /^[\x21-\x7e]{1,200}$/.test(config.token))
    );
  },

  buildRequest(config: NtfyChannelConfig, message) {
    const body = {
      topic: config.topic,
      title: truncateBytes(message.title, TITLE_MAX_BYTES),
      message: truncateBytes(messageText(message), MESSAGE_MAX_BYTES),
      priority: priorityOf(message),
      ...(message.link ? { click: message.link } : {}),
    };
    // Cut the longer text until the escaped request fits too.
    while (Buffer.byteLength(JSON.stringify(body)) > REQUEST_MAX_BYTES) {
      const field = Buffer.byteLength(body.message) >= Buffer.byteLength(body.title) ? 'message' : 'title';
      const size = Buffer.byteLength(body[field]);
      if (size <= 16) break;
      body[field] = truncateBytes(body[field], Math.floor(size * 0.8));
    }
    return {
      // JSON goes to the root of the server, the topic is in the body.
      url: new URL(`${config.serverUrl.replace(/\/+$/, '')}/`).toString(),
      method: 'POST',
      headers: { ...JSON_HEADERS, ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}) },
      body,
    };
  },

  explainError(status, body) {
    const { error } = parseJson(body);
    const text = typeof error === 'string' ? error : 'the ntfy server rejected the request';
    return status === 401 || status === 403
      ? `${text} (check the access token and the topic permissions)`
      : text;
  },
};
