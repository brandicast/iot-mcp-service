import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync
} from 'node:fs';
import { join } from 'node:path';
import { redactDeep, redactString } from './redactor.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40
};

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  flush(): void;
  close(): void;
}

export interface LoggerOptions {
  level: LogLevel;
  logDir?: string;
  maxSizeMb?: number;
  maxFiles?: number;
  writeToStdout?: boolean;
}

/**
 * Creates a structured JSON-line logger with mandatory credential redaction
 * and size-based log file rotation (app.log -> app.log.1..N).
 */
export function createLogger(options: LoggerOptions): Logger {
  const minWeight = LEVEL_WEIGHT[options.level] ?? LEVEL_WEIGHT.info;
  const maxFiles = Math.max(1, options.maxFiles ?? 5);
  const maxBytes = Math.max(1024, Math.floor((options.maxSizeMb ?? 10) * 1024 * 1024));
  const writeToStdout = options.writeToStdout ?? true;
  const logDir = options.logDir?.trim() || undefined;
  const logFilePath = logDir ? join(logDir, 'app.log') : undefined;

  if (logDir) {
    mkdirSync(logDir, { recursive: true });
  }

  let closed = false;

  const rotateIfNeeded = (incomingBytes: number): void => {
    if (!logFilePath || !existsSync(logFilePath)) return;
    let currentSize = 0;
    try {
      currentSize = statSync(logFilePath).size;
    } catch {
      return;
    }
    if (currentSize + incomingBytes < maxBytes) {
      return;
    }

    // Delete oldest file beyond maxFiles
    const oldest = `${logFilePath}.${maxFiles}`;
    if (existsSync(oldest)) {
      try {
        unlinkSync(oldest);
      } catch {
        // Ignore best-effort cleanup error
      }
    }

    // Shift app.log.(i) -> app.log.(i+1)
    for (let i = maxFiles - 1; i >= 1; i--) {
      const src = `${logFilePath}.${i}`;
      const dst = `${logFilePath}.${i + 1}`;
      if (existsSync(src)) {
        try {
          renameSync(src, dst);
        } catch {
          // Ignore rotation race
        }
      }
    }

    // Rename app.log -> app.log.1
    try {
      renameSync(logFilePath, `${logFilePath}.1`);
    } catch {
      // Ignore if file disappeared
    }
  };

  const write = (level: LogLevel, msg: string, meta?: Record<string, unknown>): void => {
    if (closed) return;
    if (LEVEL_WEIGHT[level] < minWeight) return;

    const sanitizedMeta = meta ? redactDeep(meta) : undefined;
    const payload: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      msg: redactString(msg),
      ...(sanitizedMeta ?? {})
    };

    const line = `${redactString(JSON.stringify(payload))}\n`;

    if (writeToStdout) {
      if (level === 'error') {
        process.stderr.write(line);
      } else {
        process.stdout.write(line);
      }
    }

    if (logFilePath) {
      try {
        const bytes = Buffer.byteLength(line, 'utf8');
        rotateIfNeeded(bytes);
        appendFileSync(logFilePath, line, 'utf8');
      } catch {
        // Never crash app on log write failure
      }
    }
  };

  return {
    debug: (msg, meta) => write('debug', msg, meta),
    info: (msg, meta) => write('info', msg, meta),
    warn: (msg, meta) => write('warn', msg, meta),
    error: (msg, meta) => write('error', msg, meta),
    flush: () => {
      // Synchronous appendFileSync needs no async buffer drain
    },
    close: () => {
      closed = true;
    }
  };
}
