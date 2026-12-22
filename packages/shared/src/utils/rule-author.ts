/**
 * Authors of detection rules. The Detection Rule License of SigmaHQ asks that
 * messages based on a match keep the author. The text comes from the rule, so
 * from outside: one line, capped, never markup.
 */
export const RULE_AUTHOR_MAX = 200;

export function ruleAuthor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\s\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();
  if (!text) return null;
  const chars = [...text];
  return chars.length > RULE_AUTHOR_MAX ? `${chars.slice(0, RULE_AUTHOR_MAX - 3).join('')}...` : text;
}
