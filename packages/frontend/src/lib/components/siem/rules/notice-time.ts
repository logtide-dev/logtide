import { DEFAULT_NOTICE_COOLDOWN_SECONDS } from '@logtide/shared';

const CHOICES = [0, 60, 900, 1800, 3600, 14_400, 86_400];

function parts(seconds: number): [number, string] {
  if (seconds % 3600 === 0) return [seconds / 3600, 'hour'];
  return seconds % 60 === 0 ? [seconds / 60, 'minute'] : [seconds, 'second'];
}

function duration(seconds: number): string {
  if (seconds === 0) return 'No minimum';
  const [value, unit] = parts(seconds);
  return `${value} ${unit}${value === 1 ? '' : 's'}`;
}

/** The minimum time between two notices, for a sentence: "at most every 5 minutes". */
export function noticePace(seconds: number | null): string {
  const time = seconds ?? DEFAULT_NOTICE_COOLDOWN_SECONDS;
  if (time === 0) return 'every time';
  const [value, unit] = parts(time);
  return value === 1 ? `at most every ${unit}` : `at most every ${value} ${unit}s`;
}

/** The choices of a field; a value set through the API may not be one of the usual ones. */
export function noticeOptions(current: number | null): Array<{ value: string; label: string }> {
  const all = [...new Set([...CHOICES, ...(current === null ? [] : [current])])].sort((a, b) => a - b);
  return [
    { value: '', label: `Default (${duration(DEFAULT_NOTICE_COOLDOWN_SECONDS)})` },
    ...all.map((seconds) => ({ value: String(seconds), label: duration(seconds) })),
  ];
}
