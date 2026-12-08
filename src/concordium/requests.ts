import { setTimeout as delay } from 'node:timers/promises';

interface Request {
  start(): void;
}

const defaultSpacingMs = 25;
const maxSpacingMs = 500;
const quietPeriodMs = 60_000;

export class NodeRequestBudget {
  readonly #ready: Request[] = [];
  #active = 0;
  #nextStart = 0;
  #notBefore = 0;
  #spacing = defaultSpacingMs;
  #recoverAt = 0;
  #timer: NodeJS.Timeout | undefined;

  async run<T>(task: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#schedule(task);
      } catch (error) {
        if (!isRateLimited(error)) throw error;
        const now = Date.now();
        if (now >= this.#notBefore) this.#spacing = Math.min(maxSpacingMs, this.#spacing * 2);
        this.#recoverAt = now + quietPeriodMs;
        const backoff = 500 * 2 ** attempt;
        this.#notBefore = Math.max(this.#notBefore, now + backoff);
        if (attempt >= 3) throw error;
        // Retried requests take a fresh position behind work that is already queued.
        await delay(backoff);
      }
    }
  }

  #schedule<T>(task: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      this.#ready.push({ start: () => {
        void Promise.resolve().then(task).then(resolve, reject).finally(() => {
          this.#active--;
          this.#drain();
        });
      } });
      this.#drain();
    });
  }

  #drain(): void {
    if (this.#active >= 4 || !this.#ready.length || this.#timer) return;
    const now = Date.now();
    const wait = Math.max(this.#nextStart, this.#notBefore) - now;
    if (wait > 0) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        this.#drain();
      }, wait);
      return;
    }
    const current = this.#ready.shift();
    if (!current) return;
    if (now >= this.#recoverAt && this.#spacing > defaultSpacingMs) {
      this.#spacing = Math.max(defaultSpacingMs, this.#spacing / 2);
      this.#recoverAt = now + quietPeriodMs;
    }
    this.#active++;
    this.#nextStart = now + this.#spacing;
    current.start();
    this.#drain();
  }
}

function isRateLimited(error: unknown): boolean {
  return error instanceof Error && (/(?:^|\D)429(?:\D|$)|RESOURCE_EXHAUSTED|rate limit/i.test(error.message)
    || ('code' in error && error.code === 8));
}

export const nodeBudget = new NodeRequestBudget();

/** Shares immutable finalized data between buyers and the supplier wrapper. Failed calls are retryable. */
export class FinalizedCache<K, V> {
  readonly #entries = new Map<K, Promise<V>>();

  constructor(private readonly limit: number) {}

  get(key: K): Promise<V> | undefined {
    const entry = this.#entries.get(key);
    if (entry) this.#touch(key, entry);
    return entry;
  }

  load(key: K, operation: () => Promise<V>): Promise<V> {
    const known = this.get(key);
    if (known) return known;
    const result = operation().catch((error: unknown) => {
      if (this.#entries.get(key) === result) this.#entries.delete(key);
      throw error;
    });
    this.#touch(key, result);
    return result;
  }

  set(key: K, value: V): void {
    this.#touch(key, Promise.resolve(value));
  }

  #touch(key: K, entry: Promise<V>): void {
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    if (this.#entries.size > this.limit) {
      const oldest = this.#entries.keys().next();
      if (!oldest.done) this.#entries.delete(oldest.value);
    }
  }
}
