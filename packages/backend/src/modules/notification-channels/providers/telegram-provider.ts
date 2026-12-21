/** Telegram Bot API, sendMessage: https://core.telegram.org/bots/api#sendmessage */
import type { TelegramChannelConfig } from '@logtide/shared';
import type { RegisteredProvider } from './messaging-provider.js';
import { JSON_HEADERS, messageText, parseJson, withLink } from './message-text.js';

const TEXT_MAX = 4096;
const MAX_RETRY_SECONDS = 3600;

export const telegramProvider: RegisteredProvider = {
  isValid(config: Partial<TelegramChannelConfig>) {
    return (
      // The token is part of the URL path, so nothing but its own alphabet.
      /^\d{1,20}:[A-Za-z0-9_-]{10,100}$/.test(config.botToken ?? '') &&
      /^(-?\d{1,20}|@[A-Za-z0-9_]{4,32})$/.test(config.chatId ?? '') &&
      (!config.topicId || /^\d{1,10}$/.test(config.topicId))
    );
  },

  buildRequest(config: TelegramChannelConfig, message) {
    return {
      url: `https://api.telegram.org/bot${config.botToken}/sendMessage`,
      method: 'POST',
      headers: { ...JSON_HEADERS },
      // No parse_mode: log text must not be read as markup.
      body: {
        chat_id: config.chatId,
        ...(config.topicId ? { message_thread_id: Number(config.topicId) } : {}),
        text: withLink(`${message.title}\n\n${messageText(message)}`, message.link, TEXT_MAX),
      },
    };
  },

  explainError(status, body) {
    const { description } = parseJson(body);
    if (typeof description !== 'string') return 'Telegram rejected the request';
    const text = description.replace(/^(Bad Request|Forbidden): /, '');
    return status === 401 || status === 404 ? `${text} (check the bot token)` : text;
  },

  retryDelayMs(_status, body) {
    const seconds = (parseJson(body).parameters as { retry_after?: unknown } | undefined)?.retry_after;
    return typeof seconds === 'number' && seconds > 0
      ? Math.min(seconds, MAX_RETRY_SECONDS) * 1000
      : undefined;
  },
};
