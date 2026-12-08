import { createHmac, randomBytes } from 'node:crypto';

interface ChangeWaiter {
  after: string;
  deadline: number;
  complete(revision: string): void;
  fail(cause: unknown): void;
}

const checkIntervalMs = 250;
const waitMs = 8_000;
const maxWaiters = 32;

/** Change hints contain no row data and one timer serves every pending reader. */
export class OperationsWorkspaceChanges {
  private readonly nonce = randomBytes(32);
  private readonly waiters = new Set<ChangeWaiter>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly readGeneration: () => string) {}

  async wait(after: string | undefined, signal: AbortSignal): Promise<string | undefined> {
    signal.throwIfAborted();
    const current = this.revision();
    if (after !== current) return current;
    if (this.waiters.size >= maxWaiters) return undefined;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.waiters.delete(waiter);
        signal.removeEventListener('abort', abort);
        if (this.waiters.size === 0) {
          clearTimeout(this.timer);
          this.timer = undefined;
        }
      };
      const waiter: ChangeWaiter = {
        after,
        deadline: performance.now() + waitMs,
        complete: (revision) => { cleanup(); resolve(revision); },
        fail: (cause) => { cleanup(); reject(cause); },
      };
      const abort = () => waiter.fail(signal.reason);
      this.waiters.add(waiter);
      signal.addEventListener('abort', abort, { once: true });
      this.schedule();
    });
  }

  private revision(): string {
    return createHmac('sha256', this.nonce).update(this.readGeneration()).digest('base64url');
  }

  private schedule(): void {
    if (this.timer || this.waiters.size === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      try {
        const revision = this.revision();
        const now = performance.now();
        for (const waiter of this.waiters) {
          if (waiter.after !== revision || waiter.deadline <= now) waiter.complete(revision);
        }
      } catch (cause) {
        for (const waiter of this.waiters) waiter.fail(cause);
      }
      this.schedule();
    }, checkIntervalMs);
    this.timer.unref();
  }
}
