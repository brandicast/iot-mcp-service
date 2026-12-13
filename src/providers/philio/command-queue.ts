import { GatewayError } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';

export interface PhilioCommandQueueOptions {
  maxRetries?: number;
  retryDelaysMs?: number[];
  logger: Logger;
}

interface QueueItem<T> {
  label: string;
  task: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

const DEFAULT_RETRY_DELAYS = [400, 1000];

/**
 * Serial FIFO Command Queue per Gateway instance (SPEC 5.3).
 * Prevents Z-Wave RF collisions and retries 104 (RF Busy) / 103 (Timeout) with backoff.
 */
export class PhilioCommandQueue {
  private readonly queue: QueueItem<unknown>[] = [];
  private readonly maxRetries: number;
  private readonly retryDelaysMs: number[];
  private readonly logger: Logger;
  private running = false;
  private rejectingNew = false;
  private drainWaiters: Array<() => void> = [];
  private lastError: string | null = null;

  constructor(options: PhilioCommandQueueOptions) {
    this.maxRetries = options.maxRetries ?? 2;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS;
    this.logger = options.logger;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  get inFlight(): boolean {
    return this.running;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  enqueue<T>(label: string, task: () => Promise<T>): Promise<T> {
    if (this.rejectingNew) {
      return Promise.reject(new GatewayError('Command queue is draining for shutdown'));
    }

    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        label,
        task,
        resolve: resolve as (v: unknown) => void,
        reject
      });
      void this.pump();
    });
  }

  async drain(timeoutMs = 5000): Promise<void> {
    this.rejectingNew = true;
    if (!this.running && this.queue.length === 0) {
      return;
    }

    await Promise.race([
      new Promise<void>((resolve) => {
        this.drainWaiters.push(resolve);
      }),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, timeoutMs);
        t.unref();
      })
    ]);
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift()!;
        try {
          const result = await this.executeWithRetry(item.label, item.task);
          this.lastError = null;
          item.resolve(result);
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : String(err);
          item.reject(err);
        }
      }
    } finally {
      this.running = false;
      if (this.queue.length === 0) {
        const waiters = this.drainWaiters.splice(0, this.drainWaiters.length);
        for (const w of waiters) w();
      }
    }
  }

  private async executeWithRetry<T>(label: string, task: () => Promise<T>): Promise<T> {
    let attempt = 0;
    while (true) {
      try {
        return await task();
      } catch (err) {
        const respCode =
          err instanceof GatewayError
            ? err.respCode
            : typeof err === 'object' && err !== null && 'respCode' in err
              ? Number((err as { respCode?: unknown }).respCode)
              : undefined;

        const isRetryable = respCode === 104 || respCode === 103;
        if (!isRetryable || attempt >= this.maxRetries) {
          throw err;
        }

        const delayMs =
          this.retryDelaysMs[attempt] ??
          this.retryDelaysMs[this.retryDelaysMs.length - 1] ??
          1000;

        this.logger.warn('Philio command retry due to RF Busy/Timeout', {
          label,
          respCode,
          attempt: attempt + 1,
          delayMs
        });

        attempt++;
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
}
