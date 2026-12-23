import net from 'node:net';
import type { Logger } from '../../shared/logger.js';
import type { RawPhilioEventLogEntry, RawPhilioMacroEventEntry } from './decoder.js';

export interface PhilioTcpPacket {
  mac: string;
  eventLog: RawPhilioEventLogEntry[];
  remoteIp: string;
  receivedAtMs: number;
}

export interface TcpReceiverStats {
  listening: boolean;
  host: string;
  port: number;
  connectedClients: number;
  packetsReceived: number;
  eventsDecoded: number;
  parseErrors: number;
  lastPacketAt: number | null;
  lastRemoteIp: string | null;
}

export interface PhilioTcpReceiverOptions {
  host: string;
  port: number;
  maxBufferBytes: number;
  logger: Logger;
  onEvent: (mac: string, entry: RawPhilioEventLogEntry, receivedAtMs: number) => void;
  onMacroEvent?: (mac: string, entry: RawPhilioMacroEventEntry, receivedAtMs: number) => void;
}

/**
 * TCP Event Receiver (SPEC 5.1):
 * - Per-socket line buffer stripping `\0` and splitting on `\n`
 * - Enforces maxBufferBytes per socket to prevent OOM
 * - Iterates the entire eventLog[] array (fixes legacy mimosa eventLog[0] bug)
 */
export class PhilioTcpReceiver {
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private packetsReceived = 0;
  private eventsDecoded = 0;
  private parseErrors = 0;
  private lastPacketAt: number | null = null;
  private lastRemoteIp: string | null = null;
  private boundPort: number;

  constructor(private readonly options: PhilioTcpReceiverOptions) {
    this.boundPort = options.port;
  }

  async start(): Promise<number> {
    if (this.server) return this.boundPort;

    this.server = net.createServer((socket) => {
      this.handleConnection(socket);
    });

    await new Promise<void>((resolve, reject) => {
      const srv = this.server!;
      const onError = (err: Error) => {
        srv.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        srv.off('error', onError);
        const addr = srv.address();
        if (addr && typeof addr === 'object') {
          this.boundPort = addr.port;
        }
        resolve();
      };
      srv.once('error', onError);
      srv.once('listening', onListening);
      srv.listen(this.options.port, this.options.host);
    });

    this.server.on('error', (err) => {
      this.options.logger.error('Philio TCP server error', { error: err });
    });

    this.options.logger.info('Philio TCP receiver listening', {
      host: this.options.host,
      port: this.boundPort
    });
    return this.boundPort;
  }

  async stop(): Promise<void> {
    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();

    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  getStats(): TcpReceiverStats {
    return {
      listening: this.server !== null && this.server.listening,
      host: this.options.host,
      port: this.boundPort,
      connectedClients: this.sockets.size,
      packetsReceived: this.packetsReceived,
      eventsDecoded: this.eventsDecoded,
      parseErrors: this.parseErrors,
      lastPacketAt: this.lastPacketAt,
      lastRemoteIp: this.lastRemoteIp
    };
  }

  private handleConnection(socket: net.Socket): void {
    this.sockets.add(socket);
    const remoteIp = socket.remoteAddress ?? 'unknown';
    const remotePort = socket.remotePort ?? null;
    this.options.logger.debug('Philio TCP client connected', {
      remoteIp,
      remotePort,
      connectedClients: this.sockets.size
    });
    let buffer = '';

    socket.setEncoding('utf8');

    socket.on('data', (chunk: string) => {
      // Strip null bytes frequently sent by Philio gateway sockets
      const sanitized = chunk.replace(/\0/g, '');
      buffer += sanitized;

      if (Buffer.byteLength(buffer, 'utf8') > this.options.maxBufferBytes) {
        this.parseErrors++;
        this.options.logger.warn('Philio TCP socket buffer exceeded limit, closing socket', {
          remoteIp,
          maxBufferBytes: this.options.maxBufferBytes
        });
        buffer = '';
        socket.destroy();
        return;
      }

      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (line.length > 0) {
          this.processLine(line, remoteIp);
        }
        newlineIdx = buffer.indexOf('\n');
      }
    });

    socket.on('close', () => {
      this.sockets.delete(socket);
      this.options.logger.debug('Philio TCP client disconnected', {
        remoteIp,
        remotePort,
        connectedClients: this.sockets.size
      });
      // Process trailing JSON if client closed cleanly without trailing newline
      const trailing = buffer.trim();
      if (trailing.startsWith('{') && trailing.endsWith('}')) {
        this.processLine(trailing, remoteIp);
      }
      buffer = '';
    });

    socket.on('error', (err) => {
      this.options.logger.warn('Philio TCP client socket error', { remoteIp, error: err });
      this.sockets.delete(socket);
    });
  }

  private processLine(line: string, remoteIp: string): void {
    try {
      const parsed = JSON.parse(line) as {
        mac?: string;
        eventLog?: RawPhilioEventLogEntry[];
        macroEventLog?: RawPhilioMacroEventEntry[];
      };

      const now = Date.now();
      this.packetsReceived++;
      this.lastPacketAt = now;
      this.lastRemoteIp = remoteIp;

      const mac = typeof parsed.mac === 'string' ? parsed.mac : '000000000000';
      const eventLog = Array.isArray(parsed.eventLog) ? parsed.eventLog : [];
      const macroEventLog = Array.isArray(parsed.macroEventLog) ? parsed.macroEventLog : [];

      this.options.logger.debug('Philio TCP packet received', {
        remoteIp,
        mac,
        eventCount: eventLog.length,
        ...(macroEventLog.length > 0 ? { macroEventCount: macroEventLog.length } : {})
      });

      for (const entry of eventLog) {
        if (!entry || typeof entry !== 'object') continue;
        this.eventsDecoded++;
        this.options.onEvent(mac, entry, now);
      }

      for (const entry of macroEventLog) {
        if (!entry || typeof entry !== 'object') continue;
        this.eventsDecoded++;
        this.options.onMacroEvent?.(mac, entry, now);
      }
    } catch (err) {
      this.parseErrors++;
      this.options.logger.warn('Failed to parse Philio TCP JSON line', {
        remoteIp,
        lineLength: line.length,
        error: err
      });
    }
  }
}
