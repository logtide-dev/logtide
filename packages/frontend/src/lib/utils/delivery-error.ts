/**
 * A delivery error in plain words. The stored text stays available next to it:
 * this only says what usually causes it. Null when there is nothing to add.
 */
export function explainDeliveryError(error: string): string | null {
  const status = /\bHTTP (\d{3})\b/.exec(error)?.[1];
  if (status) {
    const code = Number(status);
    if (code === 401 || code === 403) return 'The service rejected the credentials. Check the key, token or address.';
    if (code === 404 || code === 410) return 'The address or chat was not found. It may have been deleted.';
    if (code === 429) return 'The service is limiting how often it accepts messages.';
    if (code >= 500) return 'The service had an internal problem. This usually passes on its own.';
    return 'The service refused the message.';
  }
  // What a mail server says.
  if (/invalid login|\beauth\b|\b535\b/i.test(error)) {
    return 'The mail server rejected the login. Check the SMTP user and password.';
  }
  if (/recipients were rejected|mail command failed|message failed/i.test(error)) {
    return 'The mail server refused the message or a recipient.';
  }
  if (/redirect/i.test(error)) return 'The address redirects elsewhere, which is not followed. Use the final address.';
  if (/private|internal address|blocked/i.test(error) && !/^Webhook dispatch/.test(error)) {
    return 'The address points to a private network, which is not allowed.';
  }
  if (/could not resolve/i.test(error)) return 'The host name does not exist. Check the address.';
  if (/did not answer in time|timeout|aborted/i.test(error)) return 'The service did not answer in time.';
  if (/could not reach|fetch failed|ECONNREFUSED|ENOTFOUND/i.test(error)) return 'The service could not be reached.';
  return null;
}
