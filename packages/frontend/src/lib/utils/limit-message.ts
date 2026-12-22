/**
 * The API answers "Validation error" and lists what is wrong in `details`. When
 * a value is over a limit, that list is turned into a sentence for a person.
 */

interface Issue {
  code?: unknown;
  message?: unknown;
  maximum?: unknown;
  origin?: unknown;
  path?: unknown;
}

/** "emailRecipients" -> "Email recipients". */
function fieldLabel(path: unknown): string {
  const name = Array.isArray(path) ? path.filter((p) => typeof p === 'string').pop() : undefined;
  if (!name) return 'This value';
  const words = (name as string).replace(/[_-]+/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function sentence(issue: Issue): string | null {
  const message = typeof issue.message === 'string' ? issue.message : '';
  // Limits with their own words ("At most 50 recipients").
  if (/\b(at most|maximum)\b/i.test(message)) return message;
  if (issue.code !== 'too_big' || typeof issue.maximum !== 'number') return null;
  const max = issue.maximum.toLocaleString('en-US');
  const unit = issue.origin === 'string' ? ' characters' : issue.origin === 'array' ? ' items' : '';
  return `${fieldLabel(issue.path)}: at most ${max}${unit} allowed`;
}

/** The limits an error body names, or null when it is about something else. */
export function limitMessage(details: unknown): string | null {
  if (!Array.isArray(details)) return null;
  const found = details
    .map((issue) => (issue && typeof issue === 'object' ? sentence(issue as Issue) : null))
    .filter((text): text is string => text !== null);
  return found.length > 0 ? [...new Set(found)].slice(0, 3).join('. ') : null;
}
