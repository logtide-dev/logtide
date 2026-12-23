// Drain log grouping: lines are first split by service, shape (word count,
// separators, path words and first word), then joined to the most alike
// cluster of that group. Words that differ become `<*>`.

import { ANY, PLACEHOLDER, PLACEHOLDERS, type NormalizedLine } from './normalize.js';

/** Part of the fixed words two lines must share. */
const SIMILARITY = 0.7;
const MAX_CLUSTERS = 5_000;
const MAX_CLUSTERS_PER_GROUP = 100;

export interface Cluster {
  service: string;
  words: string[];
  seps: string[];
  /** Positions of the lines given to `add`. */
  members: number[];
}

/** A word made only of placeholders and punctuation says nothing about the pattern. */
const fixed = (word: string): boolean => /[^\x00-\x2F\x3A-\x40\x5B-\x60\x7B-\x7F]/.test(word.replace(PLACEHOLDERS, ''));

function similarity(template: string[], words: string[]): number {
  let same = 0;
  let count = 0;
  let equal = true;
  for (let i = 0; i < words.length; i++) {
    if (template[i] !== words[i]) equal = false;
    if (template[i] === ANY || !fixed(template[i])) continue;
    count++;
    if (template[i] === words[i]) same++;
  }
  if (count === 0) return equal ? 1 : 0;
  return same / count;
}

export class Drain {
  private readonly groups = new Map<string, Cluster[]>();
  readonly clusters: Cluster[] = [];

  /** Adds a line; false when there is no room for a new cluster. */
  add(service: string, line: NormalizedLine, position: number): boolean {
    const { words, seps } = line;
    const first = words.length > 0 && !PLACEHOLDER.test(words[0]) ? words[0] : '';
    // Paths tell requests apart even when everything else is the same.
    const paths = words.filter((word) => word.startsWith('/')).join('\u0001');
    const key = [service, words.length, seps.join('\u0001'), first, paths].join('\u0000');
    let group = this.groups.get(key);
    if (!group) this.groups.set(key, (group = []));

    let best: Cluster | undefined;
    let score = 0;
    for (const cluster of group) {
      const s = similarity(cluster.words, words);
      if (s > score) {
        best = cluster;
        score = s;
      }
    }
    if (best && score >= SIMILARITY) {
      for (let i = 0; i < words.length; i++) if (best.words[i] !== words[i]) best.words[i] = ANY;
      best.members.push(position);
      return true;
    }
    if (group.length >= MAX_CLUSTERS_PER_GROUP || this.clusters.length >= MAX_CLUSTERS) return false;
    const cluster: Cluster = { service, words: [...words], seps, members: [position] };
    group.push(cluster);
    this.clusters.push(cluster);
    return true;
  }
}

