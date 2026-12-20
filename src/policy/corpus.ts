import type { CorpusSnapshot, PolicyStore } from './store.js';

// The active corpus, in memory.
//
// Every request reads one immutable snapshot: the sections, the chunks and the epoch that
// were active when it started. A reload swaps the snapshot atomically, so a request never
// sees half of one edition and half of another. The snapshot is rebuilt from the database,
// which is why activation - not a file edit - is what changes an answer.

export type CorpusListener = (snapshot: CorpusSnapshot) => void;

export class PolicyCorpus {
  private snapshot: CorpusSnapshot | undefined;
  private readonly listeners: CorpusListener[] = [];

  constructor(private readonly store: PolicyStore, private readonly today: () => string = () => new Date().toISOString().slice(0, 10)) {}

  async load(): Promise<CorpusSnapshot> {
    this.snapshot = await this.store.loadActiveCorpus(this.today());
    return this.snapshot;
  }

  get(): CorpusSnapshot {
    if (!this.snapshot) throw new Error('The policy corpus has not been loaded yet');
    return this.snapshot;
  }

  get loaded(): boolean { return this.snapshot !== undefined; }

  onChange(listener: CorpusListener): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  }

  /** Reload and notify if the corpus actually changed (the epoch is the cheap comparison). */
  async refresh(): Promise<{ changed: boolean; snapshot: CorpusSnapshot }> {
    const previous = this.snapshot;
    const next = await this.load();
    const changed = !previous || previous.epoch !== next.epoch || previous.fingerprint !== next.fingerprint;
    if (changed) for (const listener of this.listeners) listener(next);
    return { changed, snapshot: next };
  }
}
