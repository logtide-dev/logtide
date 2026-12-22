/** Pushover Message API: https://pushover.net/api */
import type { PushoverChannelConfig } from '@logtide/shared';
import type { ChannelMessage } from '../../webhooks/types.js';
import type { RegisteredProvider } from './messaging-provider.js';
import { JSON_HEADERS, messageText, parseJson, truncate, withLink } from './message-text.js';

const TITLE_MAX = 250;
const MESSAGE_MAX = 1024;
const URL_MAX = 512;
const KEY = /^[A-Za-z0-9]{30}$/;

/** 1 bypasses quiet hours; 2 (emergency, repeats until acknowledged) is not used. */
function priorityOf(message: ChannelMessage): -1 | 0 | 1 {
  if (message.action === 'resolve') return 0;
  if (message.severity === 'critical' || message.severity === 'high') return 1;
  return message.severity === 'low' || message.severity === 'informational' ? -1 : 0;
}

export const pushoverProvider: RegisteredProvider = {
  isValid(config: Partial<PushoverChannelConfig>) {
    return KEY.test(config.userKey ?? '') && KEY.test(config.appToken ?? '');
  },

  buildRequest(config: PushoverChannelConfig, message) {
    const link = message.link;
    const asUrl = !!link && link.length <= URL_MAX;
    const text = messageText(message) || message.title;
    return {
      url: 'https://api.pushover.net/1/messages.json',
      method: 'POST',
      headers: { ...JSON_HEADERS },
      body: {
        token: config.appToken,
        user: config.userKey,
        title: truncate(message.title, TITLE_MAX),
        // A link too long for the url field goes in the message, still whole.
        message: withLink(text, asUrl ? undefined : link, MESSAGE_MAX),
        priority: priorityOf(message),
        ...(asUrl ? { url: link, url_title: 'Open in LogTide' } : {}),
      },
    };
  },

  explainError(status, body) {
    if (status === 429) return 'the monthly message limit of this application is used up';
    const { errors } = parseJson(body);
    return Array.isArray(errors) && errors.length > 0 ? errors.join(', ') : 'Pushover rejected the request';
  },

  // Pushover asks not to repeat a refused request, and to wait 5 seconds after a server error.
  retryable: (status) => status >= 500,
  retryDelayMs: (status) => (status >= 500 ? 5000 : undefined),
};
