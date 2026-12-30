import type { EnergyCounterRecord, EnergySampleRecord, OnlineStatus } from '../domain/models.js';
import type { SqliteDatabase } from './sqlite.js';

export interface EnergySummaryItem {
  deviceId: string;
  channelId: string;
  deviceName: string;
  room: string | null;
  homeId: string;
  onlineStatus: OnlineStatus;
  periodKwh: number;
  avgWatt: number | null;
  maxWatt: number | null;
  latestWatt: number | null;
  latestVoltage: number | null;
  latestCurrentMa: number | null;
  latestPf: number | null;
  lifetimeKwh: number;
  resetCount: number;
  lastResetAt: number | null;
  sampleCount: number;
}

interface CounterRow {
  device_id: string;
  channel_id: string;
  last_raw_kwh: number;
  offset_kwh: number;
  lifetime_kwh: number;
  reset_count: number;
  last_reset_at: number | null;
  updated_at: number;
}

interface SampleRow {
  id: number;
  device_id: string;
  channel_id: string;
  watt: number | null;
  voltage: number | null;
  current_ma: number | null;
  pf: number | null;
  raw_kwh: number | null;
  delta_kwh: number;
  lifetime_kwh: number | null;
  is_reset_detected: number;
  sampled_at: number;
}

export class EnergyRepository {
  constructor(private readonly db: SqliteDatabase) {}

  getCounter(deviceId: string, channelId: string): EnergyCounterRecord | null {
    const row = this.db.raw
      .prepare('SELECT * FROM energy_counters WHERE device_id = ? AND channel_id = ?')
      .get(deviceId, channelId) as unknown as CounterRow | undefined;
    if (!row) return null;
    return {
      deviceId: row.device_id,
      channelId: row.channel_id,
      lastRawKwh: row.last_raw_kwh,
      offsetKwh: row.offset_kwh,
      lifetimeKwh: row.lifetime_kwh,
      resetCount: row.reset_count,
      lastResetAt: row.last_reset_at,
      updatedAt: row.updated_at
    };
  }

  upsertCounter(counter: EnergyCounterRecord): void {
    this.db.raw
      .prepare(`
        INSERT INTO energy_counters (
          device_id, channel_id, last_raw_kwh, offset_kwh, lifetime_kwh,
          reset_count, last_reset_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(device_id, channel_id) DO UPDATE SET
          last_raw_kwh = excluded.last_raw_kwh,
          offset_kwh = excluded.offset_kwh,
          lifetime_kwh = excluded.lifetime_kwh,
          reset_count = excluded.reset_count,
          last_reset_at = excluded.last_reset_at,
          updated_at = excluded.updated_at
      `)
      .run(
        counter.deviceId,
        counter.channelId,
        counter.lastRawKwh,
        counter.offsetKwh,
        counter.lifetimeKwh,
        counter.resetCount,
        counter.lastResetAt,
        counter.updatedAt
      );
  }

  insertSample(sample: EnergySampleRecord): number {
    const res = this.db.raw
      .prepare(`
        INSERT INTO energy_samples (
          device_id, channel_id, watt, voltage, current_ma, pf,
          raw_kwh, delta_kwh, lifetime_kwh, is_reset_detected, sampled_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        sample.deviceId,
        sample.channelId,
        sample.watt,
        sample.voltage,
        sample.currentMa,
        sample.pf,
        sample.rawKwh,
        sample.deltaKwh,
        sample.lifetimeKwh,
        sample.isResetDetected ? 1 : 0,
        sample.sampledAt
      );
    return Number(res.lastInsertRowid);
  }

  getSummaryByRange(params: {
    fromMs: number;
    toMs: number;
    deviceId?: string;
    room?: string;
    homeId?: string;
  }): EnergySummaryItem[] {
    const deviceClauses: string[] = [];
    const deviceParams: (string | number)[] = [];

    if (params.homeId) {
      deviceClauses.push('d.home_id = ?');
      deviceParams.push(params.homeId);
    }
    if (params.deviceId) {
      deviceClauses.push('d.device_id = ?');
      deviceParams.push(params.deviceId);
    }
    if (params.room) {
      deviceClauses.push('LOWER(COALESCE(d.room, \'\')) = LOWER(?)');
      deviceParams.push(params.room);
    }

    const whereSql = deviceClauses.length > 0 ? `AND ${deviceClauses.join(' AND ')}` : '';

    // Combine counters and channels with meter capability so plugs with counters or samples appear
    const rows = this.db.raw
      .prepare(`
        WITH meter_targets AS (
          SELECT DISTINCT device_id, channel_id FROM energy_counters
          UNION
          SELECT DISTINCT device_id, channel_id FROM energy_samples WHERE sampled_at >= ? AND sampled_at <= ?
        ),
        agg AS (
          SELECT
            device_id,
            channel_id,
            SUM(delta_kwh) AS period_kwh,
            AVG(watt) AS avg_watt,
            MAX(watt) AS max_watt,
            COUNT(*) AS sample_count
          FROM energy_samples
          WHERE sampled_at >= ? AND sampled_at <= ?
          GROUP BY device_id, channel_id
        ),
        latest_sample AS (
          SELECT device_id, channel_id, watt, voltage, current_ma, pf
          FROM (
            SELECT
              device_id,
              channel_id,
              watt,
              voltage,
              current_ma,
              pf,
              ROW_NUMBER() OVER (
                PARTITION BY device_id, channel_id
                ORDER BY sampled_at DESC, id DESC
              ) AS rn
            FROM energy_samples
          )
          WHERE rn = 1
        )
        SELECT
          mt.device_id,
          mt.channel_id,
          COALESCE(NULLIF(TRIM(d.alias), ''), d.model_name, d.device_id) AS device_name,
          d.room,
          d.home_id,
          d.online_status,
          COALESCE(agg.period_kwh, 0) AS period_kwh,
          agg.avg_watt,
          agg.max_watt,
          ls.watt AS latest_watt,
          ls.voltage AS latest_voltage,
          ls.current_ma AS latest_current_ma,
          ls.pf AS latest_pf,
          COALESCE(ec.lifetime_kwh, 0) AS lifetime_kwh,
          COALESCE(ec.reset_count, 0) AS reset_count,
          ec.last_reset_at,
          COALESCE(agg.sample_count, 0) AS sample_count
        FROM meter_targets mt
        INNER JOIN devices d ON d.device_id = mt.device_id
        LEFT JOIN agg ON agg.device_id = mt.device_id AND agg.channel_id = mt.channel_id
        LEFT JOIN latest_sample ls ON ls.device_id = mt.device_id AND ls.channel_id = mt.channel_id
        LEFT JOIN energy_counters ec ON ec.device_id = mt.device_id AND ec.channel_id = mt.channel_id
        WHERE 1 = 1 ${whereSql}
        ORDER BY period_kwh DESC, device_name ASC
      `)
      .all(
        params.fromMs,
        params.toMs,
        params.fromMs,
        params.toMs,
        ...deviceParams
      ) as unknown as Array<{
      device_id: string;
      channel_id: string;
      device_name: string;
      room: string | null;
      home_id: string;
      online_status: OnlineStatus;
      period_kwh: number;
      avg_watt: number | null;
      max_watt: number | null;
      latest_watt: number | null;
      latest_voltage: number | null;
      latest_current_ma: number | null;
      latest_pf: number | null;
      lifetime_kwh: number;
      reset_count: number;
      last_reset_at: number | null;
      sample_count: number;
    }>;

    return rows.map((r) => {
      const isOffline = r.online_status === 'offline';
      return {
        deviceId: r.device_id,
        channelId: r.channel_id,
        deviceName: r.device_name,
        room: r.room,
        homeId: r.home_id,
        onlineStatus: r.online_status,
        periodKwh: Number(r.period_kwh.toFixed(4)),
        avgWatt: r.avg_watt !== null ? Number(r.avg_watt.toFixed(2)) : null,
        maxWatt: r.max_watt !== null ? Number(r.max_watt.toFixed(2)) : null,
        latestWatt: isOffline ? null : r.latest_watt,
        latestVoltage: isOffline ? null : r.latest_voltage,
        latestCurrentMa: isOffline ? null : r.latest_current_ma,
        latestPf: isOffline ? null : r.latest_pf,
        lifetimeKwh: Number(r.lifetime_kwh.toFixed(4)),
        resetCount: r.reset_count,
        lastResetAt: r.last_reset_at,
        sampleCount: r.sample_count
      };
    });
  }

  getSeries(params: {
    deviceId?: string;
    channelId?: string;
    fromMs: number;
    toMs: number;
    maxPoints?: number;
  }): EnergySampleRecord[] {
    const clauses: string[] = ['sampled_at >= ?', 'sampled_at <= ?'];
    const qParams: (string | number)[] = [params.fromMs, params.toMs];

    if (params.deviceId) {
      clauses.push('device_id = ?');
      qParams.push(params.deviceId);
    }
    if (params.channelId) {
      clauses.push('channel_id = ?');
      qParams.push(params.channelId);
    }

    const rows = this.db.raw
      .prepare(`
        SELECT * FROM energy_samples
        WHERE ${clauses.join(' AND ')}
        ORDER BY sampled_at ASC, id ASC
      `)
      .all(...qParams) as unknown as SampleRow[];

    const mapped: EnergySampleRecord[] = rows.map((r) => ({
      id: r.id,
      deviceId: r.device_id,
      channelId: r.channel_id,
      watt: r.watt,
      voltage: r.voltage,
      currentMa: r.current_ma,
      pf: r.pf,
      rawKwh: r.raw_kwh,
      deltaKwh: r.delta_kwh,
      lifetimeKwh: r.lifetime_kwh,
      isResetDetected: r.is_reset_detected === 1,
      sampledAt: r.sampled_at
    }));

    return downsampleSeries(mapped, params.maxPoints ?? 300);
  }

  getAggregatedSeries(params: {
    homeId?: string;
    fromMs: number;
    toMs: number;
    maxPoints?: number;
  }): EnergySampleRecord[] {
    const homeClause = params.homeId ? 'AND d.home_id = ?' : '';
    const homeArgs = params.homeId ? [params.homeId] : [];

    // Seed each channel's last-known watt prior to fromMs
    const seedRows = this.db.raw
      .prepare(`
        SELECT device_id, channel_id, watt
        FROM (
          SELECT
            s.device_id,
            s.channel_id,
            s.watt,
            ROW_NUMBER() OVER (
              PARTITION BY s.device_id, s.channel_id
              ORDER BY s.sampled_at DESC, s.id DESC
            ) AS rn
          FROM energy_samples s
          INNER JOIN devices d ON d.device_id = s.device_id
          WHERE s.sampled_at < ? AND s.watt IS NOT NULL ${homeClause}
        )
        WHERE rn = 1
      `)
      .all(params.fromMs, ...homeArgs) as unknown as Array<{
      device_id: string;
      channel_id: string;
      watt: number;
    }>;

    const lastWattByKey = new Map<string, number>();
    for (const r of seedRows) {
      lastWattByKey.set(`${r.device_id}:${r.channel_id}`, r.watt);
    }

    const sumWatts = (): number => {
      let total = 0;
      for (const w of lastWattByKey.values()) {
        total += w;
      }
      return Number(total.toFixed(2));
    };

    const windowRows = this.db.raw
      .prepare(`
        SELECT s.*
        FROM energy_samples s
        INNER JOIN devices d ON d.device_id = s.device_id
        WHERE s.sampled_at >= ? AND s.sampled_at <= ? ${homeClause}
        ORDER BY s.sampled_at ASC, s.id ASC
      `)
      .all(params.fromMs, params.toMs, ...homeArgs) as unknown as SampleRow[];

    const points: EnergySampleRecord[] = [];
    const mkPoint = (
      sampledAt: number,
      watt: number,
      deltaKwh = 0,
      isResetDetected = false
    ): EnergySampleRecord => ({
      deviceId: '__all__',
      channelId: 'all',
      watt,
      voltage: null,
      currentMa: null,
      pf: null,
      rawKwh: null,
      deltaKwh,
      lifetimeKwh: null,
      isResetDetected,
      sampledAt
    });

    if (windowRows.length === 0) {
      if (lastWattByKey.size > 0) {
        const steadyWatt = sumWatts();
        points.push(mkPoint(params.fromMs, steadyWatt));
        if (params.toMs > params.fromMs) {
          points.push(mkPoint(params.toMs, steadyWatt));
        }
      }
      return points;
    }

    if (lastWattByKey.size > 0 && windowRows[0]!.sampled_at > params.fromMs) {
      points.push(mkPoint(params.fromMs, sumWatts()));
    }

    for (const r of windowRows) {
      const key = `${r.device_id}:${r.channel_id}`;
      if (r.watt !== null) {
        lastWattByKey.set(key, r.watt);
      }
      const totalWatt = sumWatts();
      const reset = r.is_reset_detected === 1;
      const prev = points[points.length - 1];
      if (prev && prev.sampledAt === r.sampled_at) {
        prev.watt = totalWatt;
        prev.deltaKwh = Number((prev.deltaKwh + r.delta_kwh).toFixed(4));
        prev.isResetDetected = prev.isResetDetected || reset;
      } else {
        points.push(mkPoint(r.sampled_at, totalWatt, Number(r.delta_kwh.toFixed(4)), reset));
      }
    }

    return downsampleSeries(points, params.maxPoints ?? 300);
  }
}

function downsampleSeries(
  mapped: EnergySampleRecord[],
  maxPoints: number
): EnergySampleRecord[] {
  if (mapped.length <= maxPoints || maxPoints <= 2) {
    return mapped;
  }

  // Evenly downsample preserving first, last, and reset markers
  const step = (mapped.length - 1) / (maxPoints - 1);
  const sampled: EnergySampleRecord[] = [];
  let lastIdx = -1;
  for (let i = 0; i < maxPoints; i++) {
    const idx = Math.min(mapped.length - 1, Math.round(i * step));
    if (idx !== lastIdx) {
      sampled.push(mapped[idx]!);
      lastIdx = idx;
    }
  }
  return sampled;
}
