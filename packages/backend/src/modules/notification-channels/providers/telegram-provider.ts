/** Telegram Bot API, sendMessage: https://core.telegram.org/bots/api#sendmessage */
import type { TelegramChannelConfig } from '@logtide/shared';
import type { RegisteredProvider } from './messaging-provider.js';
import { JSON_HEADERS, messageText, parseJson, withLink } from './message-text.js';

const TEXT_MAX = 4096;
const MAX_RETRY_SECONDS = 3600;
/**
 * What Telegram would turn into a mention, hashtag, command, link or address:
 * @ # $ /, or a dot between a word and a domain or between numbers.
 */
const ACTIVE_TEXT = /[@#$/]|[\p{L}\p{N}]\.\p{L}{2,}|(\d{1,3}\.){3}\d/u;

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
    const logText = [message.title, message.body].filter(Boolean).join('\n\n');
    const text = withLink(`${message.title}\n\n${messageText(message)}`, message.link, TEXT_MAX);
    // Only the text that came from logs is marked, never our own link after it.
    const linked = !!message.link && text.endsWith(message.link);
    const shown = linked ? Math.max(0, text.length - message.link!.length - 2) : text.length;
    const marked = Math.min(logText.length, shown);
    return {
      url: `https://api.telegram.org/bot${config.botToken}/sendMessage`,
      method: 'POST',
      headers: { ...JSON_HEADERS },
      // No parse_mode: log text must not be read as markup. A code entity keeps
      // the characters as they are and is not meant to hold mentions or links.
      body: {
        chat_id: config.chatId,
        ...(config.topicId ? { message_thread_id: Number(config.topicId) } : {}),
        text,
        ...(marked > 0 && ACTIVE_TEXT.test(logText)
          ? { entities: [{ type: 'code', offset: 0, length: marked }] }
          : {}),
        link_preview_options: { is_disabled: true },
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
