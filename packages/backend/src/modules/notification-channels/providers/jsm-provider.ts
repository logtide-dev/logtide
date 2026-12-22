/**
 * Jira Service Management, integration events API of an API integration:
 * https://developer.atlassian.com/cloud/jira/service-desk-ops/rest/v1/api-group-integration-events/
 */
import type { JsmChannelConfig, Severity } from '@logtide/shared';
import type { RegisteredProvider } from './messaging-provider.js';
import { JSON_HEADERS, messageText, parseJson, truncate, withLink } from './message-text.js';

const ALERTS_URL = 'https://api.atlassian.com/jsm/ops/integration/v2/alerts';
const MESSAGE_MAX = 130;
const ALIAS_MAX = 512;
const DESCRIPTION_MAX = 15000;

const PRIORITIES: Record<Severity, string> = {
  critical: 'P1',
  high: 'P2',
  medium: 'P3',
  low: 'P4',
  informational: 'P5',
};

export const jsmProvider: RegisteredProvider = {
  isValid(config: Partial<JsmChannelConfig>) {
    return /^[\x21-\x7e]{8,200}$/.test(config.apiKey ?? '');
  },

  buildRequest(config: JsmChannelConfig, message) {
    const headers = { ...JSON_HEADERS, Authorization: `GenieKey ${config.apiKey}` };
    const alias = message.dedupKey.slice(0, ALIAS_MAX);
    if (message.action === 'resolve') {
      return {
        url: `${ALERTS_URL}/${encodeURIComponent(alias)}/close?identifierType=alias`,
        method: 'POST',
        headers,
        body: { source: 'LogTide', note: truncate(message.title, MESSAGE_MAX) },
      };
    }
    return {
      url: ALERTS_URL,
      method: 'POST',
      headers,
      body: {
        message: truncate(message.title, MESSAGE_MAX),
        alias,
        // A title cut to fit the message is repeated whole on top of the description.
        description: withLink(
          message.title.length > MESSAGE_MAX
            ? `${message.title}\n\n${messageText(message)}`
            : messageText(message),
          message.link,
          DESCRIPTION_MAX
        ),
        priority: PRIORITIES[message.severity ?? 'high'],
        source: 'LogTide',
      },
    };
  },

  explainError(status, body) {
    if (status === 401 || status === 403) {
      return 'the API key was rejected (use the key of an API integration)';
    }
    if (status === 429) return 'too many requests';
    const { message } = parseJson(body);
    return typeof message === 'string' ? message : 'Jira Service Management rejected the request';
  },
};
