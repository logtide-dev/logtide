/**
 * Finds which of many texts occur in another one, reading it once whatever
 * their number (Aho-Corasick).
 */
export class TextSearch {
  /** Column of each character that occurs in some text; 0 for all the others. */
  private readonly ascii = new Uint16Array(128);
  private readonly others = new Map<number, number>();
  private readonly columns: number;
  private readonly next: Int32Array;
  /** The text that ends in a state, or -1, and the next state to look at for shorter ones. */
  private readonly ends: Int32Array;
  private readonly shorter: Int32Array;

  /** Distinct, not empty. */
  constructor(texts: readonly string[]) {
    let columns = 1;
    let size = 1;
    for (const text of texts) {
      size += text.length;
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code < 128) this.ascii[code] ||= columns++;
        else if (!this.others.has(code)) this.others.set(code, columns++);
      }
    }
    this.columns = columns;
    const next = new Int32Array(size * columns);
    this.ends = new Int32Array(size).fill(-1);
    this.shorter = new Int32Array(size);

    let states = 1;
    texts.forEach((text, id) => {
      let state = 0;
      for (let i = 0; i < text.length; i++) {
        const at = state * columns + this.column(text.charCodeAt(i));
        state = next[at] ||= states++;
      }
      this.ends[state] = id;
    });

    const back = new Int32Array(states);
    const queue: number[] = [];
    for (let c = 1; c < columns; c++) if (next[c]) queue.push(next[c]);
    for (let q = 0; q < queue.length; q++) {
      const state = queue[q];
      const link = back[state];
      this.shorter[state] = this.ends[link] >= 0 ? link : this.shorter[link];
      for (let c = 1; c < columns; c++) {
        const child = next[state * columns + c];
        const fallback = next[link * columns + c];
        if (child) {
          back[child] = fallback;
          queue.push(child);
        } else {
          next[state * columns + c] = fallback;
        }
      }
    }
    this.next = next.slice(0, states * columns);
  }

  private column(code: number): number {
    return code < 128 ? this.ascii[code] : (this.others.get(code) ?? 0);
  }

  /** Calls `found` with the position of every text that occurs, possibly more than once. */
  search(text: string, found: (id: number) => void): void {
    const { next, columns, ends, shorter } = this;
    let state = 0;
    for (let i = 0; i < text.length; i++) {
      const column = this.column(text.charCodeAt(i));
      state = column === 0 ? 0 : next[state * columns + column];
      if (state === 0) continue;
      for (let s = ends[state] >= 0 ? state : shorter[state]; s !== 0; s = shorter[s]) found(ends[s]);
    }
  }
}
