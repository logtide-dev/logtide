/**
 * Few heavy requests at once in the process, one per organization. When every
 * place is taken the others wait in line: whoever has just had a turn goes to
 * the end of it, so two organizations cannot keep all the places.
 */

export class NoTurn extends Error {
  constructor(readonly reason: 'own' | 'busy') {
    super(reason === 'own' ? 'The organization already has one' : 'No place in time');
    this.name = 'NoTurn';
  }
}

export class Turns {
  private readonly running = new Set<string>();
  private readonly line: { organization: string; go: () => void }[] = [];

  constructor(private readonly places: number, private readonly waitMs: number) {}

  async run<T>(organization: string, work: () => Promise<T>): Promise<T> {
    if (this.running.has(organization) || this.line.some((w) => w.organization === organization)) throw new NoTurn('own');
    if (this.running.size >= this.places || this.line.length > 0) await this.wait(organization);
    else this.running.add(organization);
    try {
      return await work();
    } finally {
      this.running.delete(organization);
      this.next();
    }
  }

  private wait(organization: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiting = {
        organization,
        go: () => {
          clearTimeout(timer);
          this.running.add(organization);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        this.line.splice(this.line.indexOf(waiting), 1);
        reject(new NoTurn('busy'));
      }, this.waitMs);
      this.line.push(waiting);
    });
  }

  private next(): void {
    while (this.running.size < this.places && this.line.length > 0) this.line.shift()!.go();
  }
}
