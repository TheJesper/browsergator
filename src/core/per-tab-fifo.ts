import { GatewayError } from '../errors.js';

interface Job {
  owner: string;
  keys: string[];
  start(): void;
}

/** Preserve FIFO on each resource and rotate runnable jobs between active owners. */
export class PerTabFifo {
  private readonly waiting: Job[] = [];
  private readonly busy = new Set<string>();
  private readonly depths = new Map<string, number>();
  private readonly owners = new Map<string, { count: number; lastServed: number }>();
  private sequence = 0;
  private running = 0;

  constructor(
    private readonly parallelism = 8,
    private readonly maxJobs = 256,
    private readonly perKeyLimit = 32
  ) {}

  enqueue<T>(pageId: string, operation: () => Promise<T>, sharedKey?: string, owner = pageId): Promise<T> {
    const keys = sharedKey ? [pageId, sharedKey] : [pageId];
    const agent = this.owners.get(owner) ?? { count: 0, lastServed: 0 };
    if (this.running + this.waiting.length >= this.maxJobs || agent.count >= this.perKeyLimit ||
        keys.some(key => this.depth(key) >= this.perKeyLimit)) {
      return Promise.reject(new GatewayError('QUEUE_FULL', 'Queue full; operation was not dispatched'));
    }
    agent.count++;
    this.owners.set(owner, agent);
    for (const key of keys) this.depths.set(key, this.depth(key) + 1);
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        this.running++;
        agent.lastServed = ++this.sequence;
        for (const key of keys) this.busy.add(key);
        void Promise.resolve().then(operation).finally(() => {
          this.running--;
          if (--agent.count === 0) this.owners.delete(owner);
          for (const key of keys) {
            this.busy.delete(key);
            const left = this.depth(key) - 1;
            if (left) this.depths.set(key, left);
            else this.depths.delete(key);
          }
          this.drain();
        }).then(resolve, reject);
      };
      this.waiting.push({ keys, owner, start });
      this.drain();
    });
  }

  private drain(): void {
    while (this.running < this.parallelism) {
      const blocked = new Set(this.busy);
      let next = -1;
      let oldestTurn = Infinity;
      for (const [i, job] of this.waiting.entries()) {
        const lastServed = this.owners.get(job.owner)!.lastServed;
        if (lastServed < oldestTurn && job.keys.every(key => !blocked.has(key))) {
          next = i;
          oldestTurn = lastServed;
        }
        // A later job sharing a resource cannot overtake this one, even if it is waiting.
        for (const key of job.keys) blocked.add(key);
      }
      if (next === -1) return;
      this.waiting.splice(next, 1)[0]!.start();
    }
  }

  depth(key: string): number { return this.depths.get(key) ?? 0; }
  status() { return { active: this.running, queued: this.waiting.length, limit: this.parallelism }; }
}
