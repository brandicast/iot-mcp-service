import type {
  Capability,
  DeviceRecord,
  EnergyCounterRecord,
  HomeRecord,
  NormalizedChannelSnapshot,
  NormalizedDeviceSnapshot,
  OnlineStatus,
  PowerSource
} from '../domain/models.js';
import type { SqliteDatabase } from './sqlite.js';

export interface DeviceFilter {
  homeId?: string;
  room?: string;
  capability?: Capability;
  lowBatteryOnly?: boolean;
  query?: string;
}

export interface DeviceEventStateUpdate {
  lastSeenAt: number;
  onlineStatus?: OnlineStatus;
  powerSource?: PowerSource;
  batteryLevel?: number | null;
  lowBattery?: boolean;
  channel?: {
    channelId: string;
    funcType?: number;
    capability?: Capability;
    stateText?: string;
    numericValue?: number | null;
    unit?: string | null;
    basicValue?: number | null;
    rawChannelJson?: string;
    lastReportAt: number;
  };
}

interface HomeRow {
  home_id: string;
  name: string;
  provider: string;
  timezone: string;
  created_at: number;
}

interface DeviceRow {
  device_id: string;
  home_id: string;
  provider: string;
  external_id: string;
  product_code: string | null;
  model_name: string | null;
  alias: string | null;
  room: string | null;
  tags_json: string;
  power_source: PowerSource;
  battery_level: number | null;
  low_battery: number;
  online_status: OnlineStatus;
  last_seen_at: number | null;
  raw_meta_json: string;
  updated_at: number;
}

interface ChannelRow {
  device_id: string;
  channel_id: string;
  func_type: number;
  ctrl_type: number;
  capability: Capability;
  state_text: string;
  numeric_value: number | null;
  unit: string | null;
  basic_value: number | null;
  raw_channel_json: string;
  last_report_at: number;
}

interface EnergyCounterRow {
  device_id: string;
  channel_id: string;
  last_raw_kwh: number;
  offset_kwh: number;
  lifetime_kwh: number;
  reset_count: number;
  last_reset_at: number | null;
  updated_at: number;
}

export class DeviceRepository {
  constructor(private readonly db: SqliteDatabase) {}

  upsertHome(home: HomeRecord): void {
    const stmt = this.db.raw.prepare(`
      INSERT INTO homes (home_id, name, provider, timezone, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(home_id) DO UPDATE SET
        name = excluded.name,
        provider = excluded.provider,
        timezone = excluded.timezone
    `);
    stmt.run(home.homeId, home.name, home.provider, home.timezone, home.createdAt);
  }

  listHomes(): HomeRecord[] {
    const rows = this.db.raw
      .prepare('SELECT home_id, name, provider, timezone, created_at FROM homes ORDER BY created_at ASC')
      .all() as unknown as HomeRow[];
    return rows.map((r) => ({
      homeId: r.home_id,
      name: r.name,
      provider: r.provider,
      timezone: r.timezone,
      createdAt: r.created_at
    }));
  }

  /**
   * Inserts or updates a device snapshot and its channels.
   * Preserves existing user-configured alias, room, and tags_json on resync.
   */
  upsertDeviceSnapshot(snapshot: NormalizedDeviceSnapshot): void {
    const now = Date.now();
    this.db.transaction(() => {
      const existing = this.db.raw
        .prepare('SELECT alias, room, tags_json FROM devices WHERE device_id = ?')
        .get(snapshot.deviceId) as { alias: string | null; room: string | null; tags_json: string } | undefined;

      const resolvedAlias =
        existing?.alias && existing.alias.trim() !== ''
          ? existing.alias
          : (snapshot.suggestedAlias ?? null);
      const resolvedRoom =
        existing?.room && existing.room.trim() !== ''
          ? existing.room
          : (snapshot.suggestedRoom ?? null);
      const resolvedTags = existing?.tags_json ?? '[]';

      this.db.raw
        .prepare(`
          INSERT INTO devices (
            device_id, home_id, provider, external_id, product_code, model_name,
            alias, room, tags_json, power_source, battery_level, low_battery,
            online_status, last_seen_at, raw_meta_json, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(device_id) DO UPDATE SET
            home_id = excluded.home_id,
            provider = excluded.provider,
            external_id = excluded.external_id,
            product_code = COALESCE(excluded.product_code, devices.product_code),
            model_name = COALESCE(excluded.model_name, devices.model_name),
            alias = CASE
              WHEN devices.alias IS NOT NULL AND TRIM(devices.alias) != '' THEN devices.alias
              ELSE excluded.alias
            END,
            room = CASE
              WHEN devices.room IS NOT NULL AND TRIM(devices.room) != '' THEN devices.room
              ELSE excluded.room
            END,
            power_source = CASE
              WHEN excluded.power_source = 'unknown' THEN devices.power_source
              ELSE excluded.power_source
            END,
            battery_level = COALESCE(excluded.battery_level, devices.battery_level),
            low_battery = excluded.low_battery,
            online_status = excluded.online_status,
            last_seen_at = CASE
              WHEN excluded.online_status = 'offline' AND excluded.last_seen_at > 0 THEN excluded.last_seen_at
              ELSE MAX(COALESCE(devices.last_seen_at, 0), excluded.last_seen_at)
            END,
            raw_meta_json = excluded.raw_meta_json,
            updated_at = excluded.updated_at
        `)
        .run(
          snapshot.deviceId,
          snapshot.homeId,
          snapshot.provider,
          snapshot.externalId,
          snapshot.productCode,
          snapshot.modelName,
          resolvedAlias,
          resolvedRoom,
          resolvedTags,
          snapshot.powerSource,
          snapshot.batteryLevel,
          snapshot.lowBattery ? 1 : 0,
          snapshot.onlineStatus,
          snapshot.lastSeenAt,
          snapshot.rawMetaJson,
          now
        );

      const upsertCh = this.db.raw.prepare(`
        INSERT INTO device_channels (
          device_id, channel_id, func_type, ctrl_type, capability,
          state_text, numeric_value, unit, basic_value, raw_channel_json, last_report_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(device_id, channel_id) DO UPDATE SET
          func_type = excluded.func_type,
          ctrl_type = excluded.ctrl_type,
          capability = excluded.capability,
          state_text = excluded.state_text,
          numeric_value = excluded.numeric_value,
          unit = excluded.unit,
          basic_value = excluded.basic_value,
          raw_channel_json = excluded.raw_channel_json,
          last_report_at = excluded.last_report_at
      `);

      for (const ch of snapshot.channels) {
        upsertCh.run(
          snapshot.deviceId,
          ch.channelId,
          ch.funcType,
          ch.ctrlType,
          ch.capability,
          ch.stateText,
          ch.numericValue,
          ch.unit,
          ch.basicValue,
          ch.rawChannelJson,
          ch.lastReportAt
        );
      }
    });
  }

  /**
   * Updates device last_seen_at, battery state, and optionally the matching channel snapshot from an event.
   */
  updateDeviceFromEvent(
    deviceId: string,
    homeId: string,
    provider: string,
    externalId: string,
    update: DeviceEventStateUpdate
  ): void {
    const now = Date.now();
    this.db.transaction(() => {
      // Ensure minimal placeholder device exists if an event arrives before syncDevices()
      this.db.raw
        .prepare(`
          INSERT INTO devices (
            device_id, home_id, provider, external_id, power_source,
            battery_level, low_battery, online_status, last_seen_at, raw_meta_json, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?)
          ON CONFLICT(device_id) DO UPDATE SET
            power_source = CASE
              WHEN excluded.power_source != 'unknown' THEN excluded.power_source
              ELSE devices.power_source
            END,
            battery_level = CASE
              WHEN excluded.power_source = 'ac' THEN NULL
              WHEN excluded.battery_level IS NOT NULL THEN excluded.battery_level
              ELSE devices.battery_level
            END,
            low_battery = CASE
              WHEN excluded.power_source = 'ac' THEN 0
              WHEN excluded.battery_level IS NOT NULL OR excluded.low_battery = 1 THEN excluded.low_battery
              ELSE devices.low_battery
            END,
            online_status = COALESCE(excluded.online_status, devices.online_status),
            raw_meta_json = CASE
              WHEN excluded.online_status = 'online'
                AND json_valid(devices.raw_meta_json)
                AND json_extract(devices.raw_meta_json, '$.isFailNode') = 1
              THEN json_set(devices.raw_meta_json, '$.isFailNode', json('false'))
              ELSE devices.raw_meta_json
            END,
            last_seen_at = MAX(COALESCE(devices.last_seen_at, 0), excluded.last_seen_at),
            updated_at = excluded.updated_at
        `)
        .run(
          deviceId,
          homeId,
          provider,
          externalId,
          update.powerSource ?? 'unknown',
          update.batteryLevel ?? null,
          update.lowBattery ? 1 : 0,
          update.onlineStatus ?? 'online',
          update.lastSeenAt,
          now
        );

      if (update.channel) {
        const ch = update.channel;
        this.db.raw
          .prepare(`
            INSERT INTO device_channels (
              device_id, channel_id, func_type, ctrl_type, capability,
              state_text, numeric_value, unit, basic_value, raw_channel_json, last_report_at
            ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(device_id, channel_id) DO UPDATE SET
              func_type = CASE WHEN excluded.func_type > 0 THEN excluded.func_type ELSE device_channels.func_type END,
              capability = CASE
                WHEN excluded.capability IN ('unknown', 'system', 'device_wakeup') THEN device_channels.capability
                WHEN device_channels.capability IN ('switch', 'dimmer') AND excluded.capability IN ('power_meter', 'energy_meter') THEN device_channels.capability
                ELSE excluded.capability
              END,
              state_text = CASE
                WHEN device_channels.capability = 'switch' AND excluded.capability IN ('power_meter', 'energy_meter') THEN
                  CASE
                    WHEN excluded.basic_value IS NOT NULL THEN CASE WHEN excluded.basic_value > 0 THEN 'on' ELSE 'off' END
                    ELSE device_channels.state_text
                  END
                WHEN device_channels.capability = 'dimmer' AND excluded.capability IN ('power_meter', 'energy_meter') THEN device_channels.state_text
                ELSE COALESCE(NULLIF(excluded.state_text, ''), device_channels.state_text)
              END,
              numeric_value = COALESCE(excluded.numeric_value, device_channels.numeric_value),
              unit = COALESCE(excluded.unit, device_channels.unit),
              basic_value = COALESCE(excluded.basic_value, device_channels.basic_value),
              raw_channel_json = COALESCE(excluded.raw_channel_json, device_channels.raw_channel_json),
              last_report_at = MAX(device_channels.last_report_at, excluded.last_report_at)
          `)
          .run(
            deviceId,
            ch.channelId,
            ch.funcType ?? 0,
            ch.capability ?? 'unknown',
            ch.stateText ?? '',
            ch.numericValue ?? null,
            ch.unit ?? null,
            ch.basicValue ?? null,
            ch.rawChannelJson ?? '{}',
            ch.lastReportAt
          );
      }
    });
  }

  updateDeviceMeta(
    deviceId: string,
    patch: { alias?: string | null; room?: string | null; tags?: string[] }
  ): DeviceRecord | null {
    const existing = this.getDeviceById(deviceId);
    if (!existing) return null;

    const nextAlias = patch.alias !== undefined ? patch.alias : existing.alias;
    const nextRoom = patch.room !== undefined ? patch.room : existing.room;
    const nextTags = patch.tags !== undefined ? JSON.stringify(patch.tags) : JSON.stringify(existing.tags);

    this.db.raw
      .prepare('UPDATE devices SET alias = ?, room = ?, tags_json = ?, updated_at = ? WHERE device_id = ?')
      .run(nextAlias, nextRoom, nextTags, Date.now(), deviceId);

    return this.getDeviceById(deviceId);
  }

  getDeviceById(deviceId: string): DeviceRecord | null {
    const row = this.db.raw
      .prepare('SELECT * FROM devices WHERE device_id = ?')
      .get(deviceId) as unknown as DeviceRow | undefined;
    if (!row) return null;
    return this.hydrateDevices([row])[0] ?? null;
  }

  listDevices(filter: DeviceFilter = {}): DeviceRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (filter.homeId) {
      clauses.push('home_id = ?');
      params.push(filter.homeId);
    }
    if (filter.room) {
      clauses.push('LOWER(COALESCE(room, \'\')) = LOWER(?)');
      params.push(filter.room);
    }
    if (filter.lowBatteryOnly) {
      clauses.push('low_battery = 1');
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.raw
      .prepare(`SELECT * FROM devices ${whereSql} ORDER BY COALESCE(room, ''), COALESCE(alias, model_name, device_id)`)
      .all(...params) as unknown as DeviceRow[];

    let devices = this.hydrateDevices(rows);

    if (filter.capability) {
      devices = devices.filter((d) =>
        d.channels.some((c) => c.capability === filter.capability)
      );
    }

    if (filter.query && filter.query.trim()) {
      const q = filter.query.trim().toLowerCase();
      devices = devices.filter((d) => {
        const haystacks = [
          d.deviceId,
          d.externalId,
          d.alias ?? '',
          d.room ?? '',
          d.modelName ?? '',
          d.productCode ?? ''
        ];
        return haystacks.some((h) => h.toLowerCase().includes(q));
      });
    }

    return devices;
  }

  /**
   * Resolves a human/agent query (device_id, uid, alias, room, model) into matching devices.
   * Exact matches on device_id / external_id / :uid / exact alias take precedence over fuzzy matches.
   */
  resolveDevice(query: string): DeviceRecord[] {
    const trimmed = query.trim();
    if (!trimmed) return [];

    const all = this.listDevices();
    const lower = trimmed.toLowerCase();

    // 1. Exact device_id or external_id
    const exactId = all.filter(
      (d) => d.deviceId.toLowerCase() === lower || d.externalId.toLowerCase() === lower
    );
    if (exactId.length > 0) return exactId;

    // 2. Numeric UID suffix match (e.g. "260" matches "mac:260")
    if (/^\d+$/.test(trimmed)) {
      const uidMatches = all.filter((d) => d.externalId.split(':').pop() === trimmed);
      if (uidMatches.length > 0) return uidMatches;
    }

    // 3. Exact case-insensitive alias
    const exactAlias = all.filter((d) => (d.alias ?? '').trim().toLowerCase() === lower);
    if (exactAlias.length > 0) return exactAlias;

    // 4. Partial alias / room / model match
    return all.filter((d) =>
      [d.alias ?? '', d.room ?? '', d.modelName ?? '', d.deviceId].some((field) =>
        field.toLowerCase().includes(lower)
      )
    );
  }

  private hydrateDevices(rows: DeviceRow[]): DeviceRecord[] {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.device_id);
    const placeholders = ids.map(() => '?').join(',');

    const channelRows = this.db.raw
      .prepare(
        `SELECT * FROM device_channels WHERE device_id IN (${placeholders}) ORDER BY channel_id ASC`
      )
      .all(...ids) as unknown as ChannelRow[];

    const counterRows = this.db.raw
      .prepare(`SELECT * FROM energy_counters WHERE device_id IN (${placeholders})`)
      .all(...ids) as unknown as EnergyCounterRow[];

    const channelsByDevice = new Map<string, NormalizedChannelSnapshot[]>();
    for (const ch of channelRows) {
      const list = channelsByDevice.get(ch.device_id) ?? [];
      list.push({
        channelId: ch.channel_id,
        funcType: ch.func_type,
        ctrlType: ch.ctrl_type,
        capability: ch.capability,
        stateText: ch.state_text,
        numericValue: ch.numeric_value,
        unit: ch.unit,
        basicValue: ch.basic_value,
        rawChannelJson: ch.raw_channel_json,
        lastReportAt: ch.last_report_at
      });
      channelsByDevice.set(ch.device_id, list);
    }

    const countersByDevice = new Map<string, EnergyCounterRecord[]>();
    for (const c of counterRows) {
      const list = countersByDevice.get(c.device_id) ?? [];
      list.push({
        deviceId: c.device_id,
        channelId: c.channel_id,
        lastRawKwh: c.last_raw_kwh,
        offsetKwh: c.offset_kwh,
        lifetimeKwh: c.lifetime_kwh,
        resetCount: c.reset_count,
        lastResetAt: c.last_reset_at,
        updatedAt: c.updated_at
      });
      countersByDevice.set(c.device_id, list);
    }

    return rows.map((r) => {
      let tags: string[] = [];
      try {
        const parsed = JSON.parse(r.tags_json) as unknown;
        if (Array.isArray(parsed)) {
          tags = parsed.map(String);
        }
      } catch {
        tags = [];
      }

      return {
        deviceId: r.device_id,
        homeId: r.home_id,
        provider: r.provider,
        externalId: r.external_id,
        productCode: r.product_code,
        modelName: r.model_name,
        alias: r.alias,
        room: r.room,
        tags,
        powerSource: r.power_source,
        batteryLevel: r.battery_level,
        lowBattery: r.low_battery === 1,
        onlineStatus: r.online_status,
        lastSeenAt: r.last_seen_at,
        rawMetaJson: r.raw_meta_json,
        updatedAt: r.updated_at,
        channels: channelsByDevice.get(r.device_id) ?? [],
        energyCounters: countersByDevice.get(r.device_id) ?? []
      };
    });
  }
}
