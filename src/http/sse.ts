import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from '../shared/logger.js';

interface SseClient {
  id: number;
  res: ServerResponse;
}

const MAX_SSE_CLIENTS = 50;
const KEEPALIVE_INTERVAL_MS = 25_000;

/**
 * Manages Server-Sent Events (/api/events/stream) for real-time Dashboard updates.
 */
export class SseBroker {
  private readonly clients = new Set<SseClient>();
  private nextId = 1;
  private keepaliveTimer: NodeJS.Timeout | null = null;

  constructor(private readonly logger: Logger) {
    this.keepaliveTimer = setInterval(() => {
      for (const client of this.clients) {
        try {
          client.res.write(': keepalive\n\n');
        } catch {
          this.clients.delete(client);
        }
      }
    }, KEEPALIVE_INTERVAL_MS);
    this.keepaliveTimer.unref();
  }

  get clientCount(): number {
    return this.clients.size;
  }

  handleRequest(req: IncomingMessage, res: ServerResponse): void {
    if (this.clients.size >= MAX_SSE_CLIENTS) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Too many active SSE clients' }));
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });

    const client: SseClient = { id: this.nextId++, res };
    this.clients.add(client);

    this.writeEvent(res, 'connected', {
      clientId: client.id,
      timestamp: Date.now()
    });

    const cleanup = () => {
      this.clients.delete(client);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  broadcast(eventName: string, payload: unknown): void {
    if (this.clients.size === 0) return;
    const serialized = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.clients) {
      try {
        client.res.write(serialized);
      } catch (err) {
        this.logger.debug('Dropping broken SSE client', { clientId: client.id, error: err });
        this.clients.delete(client);
      }
    }
  }

  closeAll(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const client of this.clients) {
      try {
        client.res.end();
      } catch {
        // Ignore close error
      }
    }
    this.clients.clear();
  }

  private writeEvent(res: ServerResponse, eventName: string, payload: unknown): void {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  }
}
