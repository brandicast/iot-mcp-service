import type { Capability, NormalizedEvent } from '../domain/models.js';
import type { SqliteDatabase } from './sqlite.js';

export interface EventQueryFilter {
  homeId?: string;
  deviceId?: string;
  room?: string;
  eventCode?: string;
  capability?: Capability;
  fromMs?: number;
  toMs?: number;
  limit?: number;
}

export interface StoredEventRow {
  id: number;
  eventUid: string;
  deviceId: string;
  homeId: string;
  channelId: string;
  eventCode: string;
  capability: Capability;
  summary: string;
  numericValue: number | null;
  unit: string | null;
  rawJson: string;
  occurredAt: number;
  receivedAt: number;
  deviceAlias?: string | null;
  deviceRoom?: string | null;
}

interface RawEventSelectRow {
  id: number;
  event_uid: string;
  device_id: string;
  home_id: string;
  channel_id: string;
  event_code: string;
  capability: Capability;
  summary: string;
  numeric_value: number | null;
  unit: string | null;
  raw_json: string;
  occurred_at: number;
  received_at: number;
  device_alias: string | null;
  device_room: string | null;
}

export class EventRepository {
  constructor(private readonly db: SqliteDatabase) {}

  /**
   * Inserts an event idempotently using event_uid. Returns true if inserted, false if duplicate.
   */
  insertEvent(event: NormalizedEvent): boolean {
    const res = this.db.raw
      .prepare(`
        INSERT OR IGNORE INTO events (
          event_uid, device_id, home_id, channel_id, event_code,
          capability, summary, numeric_value, unit, raw_json, occurred_at, received_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        event.eventUid,
        event.deviceId,
        event.homeId,
        event.channelId,
        event.eventCode,
        event.capability,
        event.summary,
        event.numericValue,
        event.unit,
        event.rawJson,
        event.occurredAt,
        event.receivedAt
      );
    return Number(res.changes) > 0;
  }

  queryEvents(filter: EventQueryFilter = {}): StoredEventRow[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (filter.homeId) {
      clauses.push('e.home_id = ?');
      params.push(filter.homeId);
    }
    if (filter.deviceId) {
      clauses.push('e.device_id = ?');
      params.push(filter.deviceId);
    }
    if (filter.room) {
      clauses.push('LOWER(COALESCE(d.room, \'\')) = LOWER(?)');
      params.push(filter.room);
    }
    if (filter.eventCode) {
      clauses.push('e.event_code = ?');
      params.push(filter.eventCode);
    }
    if (filter.capability) {
      clauses.push('e.capability = ?');
      params.push(filter.capability);
    }
    if (filter.fromMs !== undefined) {
      clauses.push('e.occurred_at >= ?');
      params.push(filter.fromMs);
    }
    if (filter.toMs !== undefined) {
      clauses.push('e.occurred_at <= ?');
      params.push(filter.toMs);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(500, Math.max(1, filter.limit ?? 100));
    params.push(limit);

    const rows = this.db.raw
      .prepare(`
        SELECT
          e.*,
          d.alias AS device_alias,
          d.room AS device_room
        FROM events e
        LEFT JOIN devices d ON d.device_id = e.device_id
        ${whereSql}
        ORDER BY e.occurred_at DESC, e.id DESC
        LIMIT ?
      `)
      .all(...params) as unknown as RawEventSelectRow[];

    return rows.map((r) => ({
      id: r.id,
      eventUid: r.event_uid,
      deviceId: r.device_id,
      homeId: r.home_id,
      channelId: r.channel_id,
      eventCode: r.event_code,
      capability: r.capability,
      summary: r.summary,
      numericValue: r.numeric_value,
      unit: r.unit,
      rawJson: r.raw_json,
      occurredAt: r.occurred_at,
      receivedAt: r.received_at,
      deviceAlias: r.device_alias,
      deviceRoom: r.device_room
    }));
  }

  getRecentEventsByCodes(
    eventCodes: string[],
    sinceMs: number,
    homeId?: string,
    limit = 100
  ): StoredEventRow[] {
    if (eventCodes.length === 0) return [];
    const placeholders = eventCodes.map(() => '?').join(',');
    const params: (string | number)[] = [...eventCodes, sinceMs];
    let homeClause = '';
    if (homeId) {
      homeClause = 'AND e.home_id = ?';
      params.push(homeId);
    }
    params.push(limit);

    const rows = this.db.raw
      .prepare(`
        SELECT
          e.*,
          d.alias AS device_alias,
          d.room AS device_room
        FROM events e
        LEFT JOIN devices d ON d.device_id = e.device_id
        WHERE e.event_code IN (${placeholders})
          AND e.occurred_at >= ?
          ${homeClause}
        ORDER BY e.occurred_at DESC, e.id DESC
        LIMIT ?
      `)
      .all(...params) as unknown as RawEventSelectRow[];

    return rows.map((r) => ({
      id: r.id,
      eventUid: r.event_uid,
      deviceId: r.device_id,
      homeId: r.home_id,
      channelId: r.channel_id,
      eventCode: r.event_code,
      capability: r.capability,
      summary: r.summary,
      numericValue: r.numeric_value,
      unit: r.unit,
      rawJson: r.raw_json,
      occurredAt: r.occurred_at,
      receivedAt: r.received_at,
      deviceAlias: r.device_alias,
      deviceRoom: r.device_room
    }));
  }
}
