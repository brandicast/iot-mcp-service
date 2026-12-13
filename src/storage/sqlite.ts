import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Logger } from '../shared/logger.js';

export interface SqliteDatabase {
  readonly raw: DatabaseSync;
  readonly isMemory: boolean;
  transaction<T>(fn: () => T): T;
  runRetentionCleanup(nowMs?: number): {
    eventsDeleted: number;
    energySamplesDeleted: number;
    auditLogsDeleted: number;
  };
  close(): void;
}

export interface SqliteOptions {
  dbPath: string;
  retentionDays: number;
  logger: Logger;
  enableAutoRetentionTimer?: boolean;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS homes (
  home_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  provider TEXT NOT NULL,
  timezone TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  home_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  product_code TEXT,
  model_name TEXT,
  alias TEXT,
  room TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  power_source TEXT NOT NULL DEFAULT 'unknown',
  battery_level INTEGER,
  low_battery INTEGER NOT NULL DEFAULT 0,
  online_status TEXT NOT NULL DEFAULT 'unknown',
  last_seen_at INTEGER,
  raw_meta_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (home_id) REFERENCES homes(home_id) ON DELETE CASCADE,
  UNIQUE(home_id, provider, external_id)
);

CREATE TABLE IF NOT EXISTS device_channels (
  device_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  func_type INTEGER NOT NULL DEFAULT 0,
  ctrl_type INTEGER NOT NULL DEFAULT 0,
  capability TEXT NOT NULL,
  state_text TEXT NOT NULL DEFAULT '',
  numeric_value REAL,
  unit TEXT,
  basic_value INTEGER,
  raw_channel_json TEXT NOT NULL DEFAULT '{}',
  last_report_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, channel_id),
  FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_uid TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL,
  home_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  event_code TEXT NOT NULL,
  capability TEXT NOT NULL,
  summary TEXT NOT NULL,
  numeric_value REAL,
  unit TEXT,
  raw_json TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_device_time
  ON events (device_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_occurred
  ON events (occurred_at);

CREATE TABLE IF NOT EXISTS energy_counters (
  device_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  last_raw_kwh REAL NOT NULL,
  offset_kwh REAL NOT NULL DEFAULT 0,
  lifetime_kwh REAL NOT NULL DEFAULT 0,
  reset_count INTEGER NOT NULL DEFAULT 0,
  last_reset_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, channel_id),
  FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS energy_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  watt REAL,
  voltage REAL,
  current_ma REAL,
  pf REAL,
  raw_kwh REAL,
  delta_kwh REAL NOT NULL DEFAULT 0,
  lifetime_kwh REAL,
  is_reset_detected INTEGER NOT NULL DEFAULT 0,
  sampled_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_energy_samples_time
  ON energy_samples (device_id, channel_id, sampled_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_type TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  device_id TEXT,
  command TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  result_status TEXT NOT NULL,
  resp_code INTEGER,
  error_message TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_created
  ON audit_logs (created_at DESC);
`;

const ONE_DAY_MS = 86_400_000;

/**
 * Initializes node:sqlite database with WAL mode, migrations, and retention cleanup.
 */
export function createSqliteDatabase(options: SqliteOptions): SqliteDatabase {
  const isMemory = options.dbPath === ':memory:' || options.dbPath.startsWith('file::memory:');
  if (!isMemory) {
    mkdirSync(dirname(options.dbPath), { recursive: true });
  }

  const db = new DatabaseSync(options.dbPath);

  if (!isMemory) {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
  }
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);

  let closed = false;

  const transaction = <T>(fn: () => T): T => {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure if already rolled back
      }
      throw err;
    }
  };

  const runRetentionCleanup = (now = Date.now()) => {
    const cutoff = now - options.retentionDays * ONE_DAY_MS;
    const delEvents = db.prepare('DELETE FROM events WHERE occurred_at < ?');
    const delSamples = db.prepare('DELETE FROM energy_samples WHERE sampled_at < ?');
    const delAudits = db.prepare('DELETE FROM audit_logs WHERE created_at < ?');

    const result = transaction(() => {
      const r1 = delEvents.run(cutoff);
      const r2 = delSamples.run(cutoff);
      const r3 = delAudits.run(cutoff);
      return {
        eventsDeleted: Number(r1.changes),
        energySamplesDeleted: Number(r2.changes),
        auditLogsDeleted: Number(r3.changes)
      };
    });

    if (
      result.eventsDeleted > 0 ||
      result.energySamplesDeleted > 0 ||
      result.auditLogsDeleted > 0
    ) {
      options.logger.info('SQLite retention cleanup completed', {
        cutoff,
        ...result
      });
    }
    return result;
  };

  runRetentionCleanup();

  let timer: NodeJS.Timeout | null = null;
  if (options.enableAutoRetentionTimer !== false) {
    timer = setInterval(() => {
      try {
        runRetentionCleanup();
      } catch (err) {
        options.logger.error('Periodic retention cleanup failed', { error: err });
      }
    }, ONE_DAY_MS);
    timer.unref();
  }

  const close = () => {
    if (closed) return;
    closed = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    try {
      if (!isMemory) {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      }
    } catch (err) {
      options.logger.warn('SQLite WAL checkpoint failed during close', { error: err });
    }
    db.close();
  };

  return {
    raw: db,
    isMemory,
    transaction,
    runRetentionCleanup,
    close
  };
}
