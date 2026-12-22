/** Text boxes to configuration values and back. */

export const toList = (text: string): string[] =>
  text
    .split(/[\n,]/)
    .map((v) => v.trim())
    .filter(Boolean);

export const fromList = (values: string[] | undefined): string => (values ?? []).join('\n');
