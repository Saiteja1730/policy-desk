import type { IndexQueue } from './queue.js';
import type { PolicyIndexer } from './indexer.js';

// The worker loop.
//
// One loop, one job at a time by default. The loop is deliberately boring: claim, run, record.
// Everything that could make it unbounded lives in the queue (attempt limits, backoff, dead
// letters) rather than in this file, and the worker can be driven one job at a time by a test
// with `runOnce()` - which is how the retry and failure paths are exercised without waiting
// for a timer.

export type WorkerOutcome = 'idle' | 'succeeded' | 'skipped' | 'retrying' | 'failed';

export type WorkerDeps = {
  queue: IndexQueue;
  indexer: PolicyIndexer;
  /** How often the delayed set is checked for jobs that are due. */
  promoteEveryMs?: number;
  logger?: (event: Record<string, unknown>) => void;
};

export class IndexWorker {
  private readonly log: (event: Record<string, unknown>) => void;
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(private readonly deps: WorkerDeps) {
    this.log = deps.logger ?? (() => undefined);
  }

  async runOnce(timeoutSeconds = 1): Promise<WorkerOutcome> {
    await this.deps.queue.promoteDue();
    const job = await this.deps.queue.claim(timeoutSeconds);
    if (!job) return 'idle';
    try {
      const result = await this.deps.indexer.runJob(job);
      if (result.outcome === 'skipped') {
        await this.deps.queue.skip(job, result.result);
        return 'skipped';
      }
      await this.deps.queue.complete(job, result.result);
      return 'succeeded';
    } catch (error) {
      const state = await this.deps.queue.fail(job, error);
      return state;
    }
  }

  /** Work through up to `max` jobs, stopping early when the queue is empty. */
  async drain(max = 20): Promise<{ processed: number; succeeded: number; failed: number; retrying: number; skipped: number }> {
    const summary = { processed: 0, succeeded: 0, failed: 0, retrying: 0, skipped: 0 };
    for (let index = 0; index < max; index++) {
      const outcome = await this.runOnce(0);
      if (outcome === 'idle') break;
      summary.processed++;
      if (outcome === 'succeeded') summary.succeeded++;
      else if (outcome === 'skipped') summary.skipped++;
      else if (outcome === 'failed') summary.failed++;
      else summary.retrying++;
    }
    return summary;
  }

  /** Start the loop. Returns a stop function; safe to call twice. */
  start(pollMs = 1000): () => void {
    if (this.timer) return () => this.stop();
    const tick = async () => {
      if (this.running) return;
      this.running = true;
      try {
        // Drain what is available, then sleep. The claim blocks for at most one second.
        for (let index = 0; index < 5; index++) {
          const outcome = await this.runOnce(1);
          if (outcome === 'idle') break;
        }
      } catch (error) {
        this.log({ level: 'error', event: 'index_worker_error', detail: (error as Error).message });
      } finally {
        this.running = false;
      }
    };
    this.timer = setInterval(() => { void tick(); }, pollMs);
    this.timer.unref?.();
    void tick();
    return () => this.stop();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
