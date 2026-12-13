import type { AuditLogRecord } from '../domain/models.js';
import { redactDeep, redactString } from '../shared/redactor.js';
import type { SqliteDatabase } from './sqlite.js';

export interface AuditFilter {
  actorType?: 'mcp' | 'dashboard';
  actorName?: string;
  deviceId?: string;
  limit?: number;
}

interface AuditRow {
  id: number;
  actor_type: 'mcp' | 'dashboard';
  actor_name: string;
  device_id: string | null;
  command: string;
  payload_json: string;
  result_status: 'ok' | 'queued' | 'rejected' | 'error';
  resp_code: number | null;
  error_message: string | null;
  created_at: number;
}

export class AuditRepository {
  constructor(private readonly db: SqliteDatabase) {}

  insertAuditLog(entry: Omit<AuditLogRecord, 'id'>): number {
    let safePayload = entry.payloadJson;
    try {
      const parsed = JSON.parse(entry.payloadJson) as unknown;
      safePayload = JSON.stringify(redactDeep(parsed));
    } catch {
      safePayload = redactString(entry.payloadJson);
    }
    const safeErr = entry.errorMessage ? redactString(entry.errorMessage) : null;

    const res = this.db.raw
      .prepare(`
        INSERT INTO audit_logs (
          actor_type, actor_name, device_id, command, payload_json,
          result_status, resp_code, error_message, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.actorType,
        entry.actorName,
        entry.deviceId,
        entry.command,
        safePayload,
        entry.resultStatus,
        entry.respCode,
        safeErr,
        entry.createdAt
      );
    return Number(res.lastInsertRowid);
  }

  queryAuditLogs(filter: AuditFilter = {}): AuditLogRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (filter.actorType) {
      clauses.push('actor_type = ?');
      params.push(filter.actorType);
    }
    if (filter.actorName) {
      clauses.push('actor_name = ?');
      params.push(filter.actorName);
    }
    if (filter.deviceId) {
      clauses.push('device_id = ?');
      params.push(filter.deviceId);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(500, Math.max(1, filter.limit ?? 100));
    params.push(limit);

    const rows = this.db.raw
      .prepare(`SELECT * FROM audit_logs ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...params) as unknown as AuditRow[];

    return rows.map((r) => ({
      id: r.id,
      actorType: r.actor_type,
      actorName: r.actor_name,
      deviceId: r.device_id,
      command: r.command,
      payloadJson: r.payload_json,
      resultStatus: r.result_status,
      respCode: r.resp_code,
      errorMessage: r.error_message,
      createdAt: r.created_at
    }));
  }
}
