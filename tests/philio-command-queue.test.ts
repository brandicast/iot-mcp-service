import { describe, expect, it } from 'vitest';
import { PhilioCommandQueue } from '../src/providers/philio/command-queue.js';
import { GatewayError } from '../src/shared/errors.js';
import { createLogger } from '../src/shared/logger.js';

describe('PhilioCommandQueue', () => {
  it('executes concurrent tasks serially in FIFO order', async () => {
    const logger = createLogger({ level: 'error', writeToStdout: false });
    const queue = new PhilioCommandQueue({ maxRetries: 2, retryDelaysMs: [5, 10], logger });

    const order: string[] = [];
    let active = 0;
    let maxActive = 0;

    const makeTask = (name: string, delayMs: number) =>
      queue.enqueue(name, async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        order.push(`start:${name}`);
        await new Promise((r) => setTimeout(r, delayMs));
        order.push(`end:${name}`);
        active--;
        return name;
      });

    const results = await Promise.all([makeTask('A', 20), makeTask('B', 5), makeTask('C', 5)]);
    expect(results).toEqual(['A', 'B', 'C']);
    expect(maxActive).toBe(1);
    expect(order).toEqual(['start:A', 'end:A', 'start:B', 'end:B', 'start:C', 'end:C']);
  });

  it('retries on 104 RF Busy and 103 Timeout and fails after maxRetries', async () => {
    const logger = createLogger({ level: 'error', writeToStdout: false });
    const queue = new PhilioCommandQueue({ maxRetries: 2, retryDelaysMs: [5, 10], logger });

    let attempts = 0;
    const okResult = await queue.enqueue('retry-ok', async () => {
      attempts++;
      if (attempts === 1) throw new GatewayError('RF Busy', 104);
      if (attempts === 2) throw new GatewayError('Timeout', 103);
      return 'done';
    });
    expect(okResult).toBe('done');
    expect(attempts).toBe(3);

    let failAttempts = 0;
    await expect(
      queue.enqueue('retry-fail', async () => {
        failAttempts++;
        throw new GatewayError('RF Busy', 104);
      })
    ).rejects.toThrow('RF Busy');
    expect(failAttempts).toBe(3);
  });

  it('does not retry non-transient errors such as 102 Invalid UID', async () => {
    const logger = createLogger({ level: 'error', writeToStdout: false });
    const queue = new PhilioCommandQueue({ maxRetries: 2, retryDelaysMs: [5, 10], logger });

    let attempts = 0;
    await expect(
      queue.enqueue('invalid-uid', async () => {
        attempts++;
        throw new GatewayError('Invalid UID', 102);
      })
    ).rejects.toThrow('Invalid UID');
    expect(attempts).toBe(1);
  });
});
