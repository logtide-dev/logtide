/** What a browser says when a request never got an answer. */
const NO_ANSWER = /^(TypeError: )?(failed to fetch|load failed|networkerror)\b[^:]*\.?$/i;

/** The message of a failed load, in words that mean something to the person reading. */
export function readableError(message: string): string {
  return NO_ANSWER.test(message.trim()) ? 'Could not reach the server. Check your connection and try again.' : message;
}
