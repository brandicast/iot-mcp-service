import type { CoreConfig } from '../config/config.js';
import type {
  AlertItem,
  AuditLogRecord,
  Capability,
  DeviceRecord,
  EnergySampleRecord,
  HomeRecord,
  OnlineStatus,
  ProviderHealthStatus,
  RoutineKind,
  RoutineSummary,
  SceneSummary
} from '../domain/models.js';
import type { ProviderRegistry } from '../domain/provider.js';
import { buildRoutineSummary } from '../providers/philio/decoder.js';
import { ConflictError, NotFoundError } from '../shared/errors.js';
import { getPeriodRangeMs, toEpochMs, type EnergyPeriod } from '../shared/time.js';
import type { AuditFilter, AuditRepository } from '../storage/audit-repo.js';
import type { DeviceFilter, DeviceRepository } from '../storage/device-repo.js';
import type { EnergyRepository, EnergySummaryItem } from '../storage/energy-repo.js';
import type { EventQueryFilter, EventRepository, StoredEventRow } from '../storage/event-repo.js';

export interface RoutineFilter {
  homeId?: string;
  kind?: RoutineKind;
  enabled?: boolean;
  query?: string;
}

export interface QueryServiceDeps {
  deviceRepo: DeviceRepository;
  eventRepo: EventRepository;
  energyRepo: EnergyRepository;
  auditRepo: AuditRepository;
  providerRegistry: ProviderRegistry;
  config: CoreConfig;
}

export class QueryService {
  private readonly deviceRepo: DeviceRepository;
  private readonly eventRepo: EventRepository;
  private readonly energyRepo: EnergyRepository;
  private readonly auditRepo: AuditRepository;
  private readonly providerRegistry: ProviderRegistry;
  private readonly config: CoreConfig;

  constructor(deps: QueryServiceDeps) {
    this.deviceRepo = deps.deviceRepo;
    this.eventRepo = deps.eventRepo;
    this.energyRepo = deps.energyRepo;
    this.auditRepo = deps.auditRepo;
    this.providerRegistry = deps.providerRegistry;
    this.config = deps.config;
  }

  listHomes(): HomeRecord[] {
    return this.deviceRepo.listHomes();
  }

  listDevices(filter: DeviceFilter = {}): DeviceRecord[] {
    return this.deviceRepo.listDevices(filter);
  }

  getDeviceState(deviceQuery: string): DeviceRecord {
    const matches = this.deviceRepo.resolveDevice(deviceQuery);
    if (matches.length === 0) {
      throw new NotFoundError(`Device not found: ${deviceQuery}`);
    }
    if (matches.length > 1) {
      throw new ConflictError(`Multiple devices matched "${deviceQuery}"`, {
        candidates: matches.map((d) => ({
          deviceId: d.deviceId,
          alias: d.alias,
          room: d.room,
          modelName: d.modelName
        }))
      });
    }
    return matches[0]!;
  }

  queryEvents(filter: EventQueryFilter = {}): StoredEventRow[] {
    return this.eventRepo.queryEvents(filter);
  }

  listAuditLogs(filter: AuditFilter = {}): AuditLogRecord[] {
    return this.auditRepo.queryAuditLogs(filter);
  }

  getEnergyReport(params: {
    deviceQuery?: string;
    room?: string;
    homeId?: string;
    period?: EnergyPeriod | 'custom';
    from?: string | number;
    to?: string | number;
  }): {
    period: string;
    fromMs: number;
    toMs: number;
    pricePerKwh: number;
    totalKwh: number;
    estimatedCost: number;
    totalLiveWatt: number;
    items: Array<EnergySummaryItem & { estimatedCost: number }>;
  } {
    const now = Date.now();
    const period = params.period ?? 'today';
    let fromMs: number;
    let toMs: number;

    if (period === 'custom' && params.from !== undefined) {
      fromMs = toEpochMs(params.from);
      toMs = params.to !== undefined ? toEpochMs(params.to) : now;
    } else {
      const standardPeriod: EnergyPeriod =
        period === 'week' || period === 'month' ? period : 'today';
      const range = getPeriodRangeMs(standardPeriod, this.config.timezone, now);
      fromMs = range.fromMs;
      toMs = range.toMs;
    }

    let deviceId: string | undefined;
    if (params.deviceQuery) {
      deviceId = this.getDeviceState(params.deviceQuery).deviceId;
    }

    const rawItems = this.energyRepo.getSummaryByRange({
      fromMs,
      toMs,
      deviceId,
      room: params.room,
      homeId: params.homeId
    });

    const pricePerKwh = this.config.energyPricePerKwh;
    const items = rawItems.map((item) => ({
      ...item,
      estimatedCost: Number((item.periodKwh * pricePerKwh).toFixed(2))
    }));

    const totalKwh = Number(items.reduce((acc, i) => acc + i.periodKwh, 0).toFixed(4));
    const totalLiveWatt = Number(
      items.reduce((acc, i) => acc + (i.latestWatt ?? 0), 0).toFixed(2)
    );

    return {
      period,
      fromMs,
      toMs,
      pricePerKwh,
      totalKwh,
      estimatedCost: Number((totalKwh * pricePerKwh).toFixed(2)),
      totalLiveWatt,
      items
    };
  }

  getEnergySeries(params: {
    homeId?: string;
    deviceId?: string;
    channelId?: string;
    fromMs?: number;
    toMs?: number;
    hours?: number;
    maxPoints?: number;
  }): EnergySampleRecord[] {
    const toMs = params.toMs ?? Date.now();
    const hours = params.hours ?? 24;
    const fromMs = params.fromMs ?? toMs - hours * 3_600_000;
    const maxPoints = params.maxPoints ?? 300;

    if (!params.deviceId || params.deviceId === '__all__') {
      return this.energyRepo.getAggregatedSeries({
        homeId: params.homeId,
        fromMs,
        toMs,
        maxPoints
      });
    }

    return this.energyRepo.getSeries({
      deviceId: params.deviceId,
      channelId: params.channelId,
      fromMs,
      toMs,
      maxPoints
    });
  }

  getAlerts(params: { homeId?: string; staleHours?: number } = {}): AlertItem[] {
    const now = Date.now();
    const defaultStaleHours = params.staleHours ?? 24;
    const staleThresholdMs = defaultStaleHours * 3_600_000;
    const devices = this.deviceRepo.listDevices({ homeId: params.homeId });
    const deviceMap = new Map(devices.map((d) => [d.deviceId, d]));
    const alerts: AlertItem[] = [];

    for (const d of devices) {
      const name = d.alias || d.modelName || d.deviceId;
      let meta: Record<string, unknown> = {};
      try {
        meta = JSON.parse(d.rawMetaJson) as Record<string, unknown>;
      } catch {
        meta = {};
      }

      if (d.lowBattery) {
        alerts.push({
          severity: 'warning',
          type: 'low_battery',
          deviceId: d.deviceId,
          deviceName: name,
          room: d.room,
          homeId: d.homeId,
          message:
            d.batteryLevel !== null
              ? `Low battery (${d.batteryLevel}%)`
              : 'Low battery alert reported',
          detectedAt: d.lastSeenAt ?? d.updatedAt,
          details: { batteryLevel: d.batteryLevel }
        });
      }

      if (d.lastSeenAt && now - d.lastSeenAt > staleThresholdMs) {
        const hoursAgo = Math.round((now - d.lastSeenAt) / 3_600_000);
        alerts.push({
          severity: 'warning',
          type: 'stale_device',
          deviceId: d.deviceId,
          deviceName: name,
          room: d.room,
          homeId: d.homeId,
          message: `No report received for ${hoursAgo} hours`,
          detectedAt: d.lastSeenAt,
          details: { hoursAgo, thresholdHours: defaultStaleHours }
        });
      }

      if (meta.isFailNode === true || d.onlineStatus === 'offline') {
        alerts.push({
          severity: 'critical',
          type: 'fail_node',
          deviceId: d.deviceId,
          deviceName: name,
          room: d.room,
          homeId: d.homeId,
          message: 'Device flagged as failed or offline node',
          detectedAt: d.updatedAt
        });
      }

      if (typeof meta.rssi === 'number' && meta.rssi > 0 && meta.rssi < 30) {
        alerts.push({
          severity: 'info',
          type: 'weak_rssi',
          deviceId: d.deviceId,
          deviceName: name,
          room: d.room,
          homeId: d.homeId,
          message: `Weak RF signal (RSSI=${meta.rssi})`,
          detectedAt: d.updatedAt,
          details: { rssi: meta.rssi }
        });
      }

      if (typeof meta.packetWait === 'number' && meta.packetWait > 0) {
        alerts.push({
          severity: 'info',
          type: 'packet_wait',
          deviceId: d.deviceId,
          deviceName: name,
          room: d.room,
          homeId: d.homeId,
          message: `${meta.packetWait} command(s) queued waiting for device wakeup`,
          detectedAt: d.updatedAt,
          details: { packetWait: meta.packetWait }
        });
      }
    }

    // Recent event-driven alerts (last 7 days)
    const since7d = now - 7 * 86_400_000;
    const alertCodes = ['1008', '4001', '4104', '4105', '4107', '4120', '4813', 'meter_reset'];
    const recentEvents = this.eventRepo.getRecentEventsByCodes(alertCodes, since7d, params.homeId, 100);

    for (const ev of recentEvents) {
      const dev = deviceMap.get(ev.deviceId);
      const name = ev.deviceAlias || dev?.alias || dev?.modelName || ev.deviceId;
      const room = ev.deviceRoom ?? dev?.room ?? null;

      if (ev.eventCode === '1008') {
        alerts.push({
          severity: 'warning',
          type: 'inclusion_incomplete',
          deviceId: ev.deviceId,
          deviceName: name,
          room,
          homeId: ev.homeId,
          message: ev.summary,
          detectedAt: ev.occurredAt
        });
      } else if (ev.eventCode === '4001') {
        alerts.push({
          severity: 'warning',
          type: 'tamper',
          deviceId: ev.deviceId,
          deviceName: name,
          room,
          homeId: ev.homeId,
          message: ev.summary,
          detectedAt: ev.occurredAt
        });
      } else if (ev.eventCode === '4120') {
        alerts.push({
          severity: 'critical',
          type: 'power_overload',
          deviceId: ev.deviceId,
          deviceName: name,
          room,
          homeId: ev.homeId,
          message: ev.summary,
          detectedAt: ev.occurredAt
        });
      } else if (['4104', '4105', '4107', '4813'].includes(ev.eventCode)) {
        alerts.push({
          severity: 'critical',
          type: 'safety_hazard',
          deviceId: ev.deviceId,
          deviceName: name,
          room,
          homeId: ev.homeId,
          message: ev.summary,
          detectedAt: ev.occurredAt
        });
      } else if (ev.eventCode === 'meter_reset') {
        alerts.push({
          severity: 'info',
          type: 'meter_reset',
          deviceId: ev.deviceId,
          deviceName: name,
          room,
          homeId: ev.homeId,
          message: ev.summary,
          detectedAt: ev.occurredAt
        });
      }
    }

    const severityRank = { critical: 0, warning: 1, info: 2 };
    return alerts.sort(
      (a, b) => severityRank[a.severity] - severityRank[b.severity] || b.detectedAt - a.detectedAt
    );
  }

  getOverviewSummary(homeId?: string): {
    homes: HomeRecord[];
    deviceCount: number;
    activeSwitches: Array<{ deviceId: string; name: string; room: string | null; channelId: string }>;
    switches: Array<{
      deviceId: string;
      name: string;
      room: string | null;
      channelId: string;
      capability: 'switch' | 'dimmer';
      state: 'on' | 'off';
      stateText: string;
      onlineStatus: OnlineStatus;
      watt: number | null;
      lastSeenAt: number | null;
    }>;
    environmentByRoom: Record<string, Array<{ deviceId: string; name: string; capability: Capability; value: number | null; unit: string | null; stateText: string }>>;
    energyToday: { totalKwh: number; totalLiveWatt: number; estimatedCost: number };
    alerts: AlertItem[];
  } {
    const homes = this.listHomes();
    const devices = this.listDevices({ homeId });
    const activeSwitches: Array<{
      deviceId: string;
      name: string;
      room: string | null;
      channelId: string;
    }> = [];
    const switches: Array<{
      deviceId: string;
      name: string;
      room: string | null;
      channelId: string;
      capability: 'switch' | 'dimmer';
      state: 'on' | 'off';
      stateText: string;
      onlineStatus: OnlineStatus;
      watt: number | null;
      lastSeenAt: number | null;
    }> = [];
    const environmentByRoom: Record<
      string,
      Array<{
        deviceId: string;
        name: string;
        capability: Capability;
        value: number | null;
        unit: string | null;
        stateText: string;
      }>
    > = {};

    const envCapabilities = new Set<Capability>([
      'temperature',
      'humidity',
      'illuminance',
      'air_quality',
      'uv_index'
    ]);

    for (const d of devices) {
      const name = d.alias || d.modelName || d.deviceId;
      const roomKey = d.room || 'Unassigned';

      for (const ch of d.channels) {
        if (ch.capability === 'switch' || ch.capability === 'dimmer') {
          const isOn =
            (ch.basicValue !== null && ch.basicValue > 0) ||
            ch.stateText.toLowerCase() === 'on';
          const isOffline = d.onlineStatus === 'offline';
          switches.push({
            deviceId: d.deviceId,
            name,
            room: d.room,
            channelId: ch.channelId,
            capability: ch.capability,
            state: isOn ? 'on' : 'off',
            stateText: ch.stateText,
            onlineStatus: d.onlineStatus,
            watt: isOffline ? null : (ch.unit === 'W' ? ch.numericValue : null),
            lastSeenAt: d.lastSeenAt
          });
          if (isOn && !isOffline) {
            activeSwitches.push({
              deviceId: d.deviceId,
              name,
              room: d.room,
              channelId: ch.channelId
            });
          }
        }

        if (envCapabilities.has(ch.capability)) {
          const list = environmentByRoom[roomKey] ?? [];
          list.push({
            deviceId: d.deviceId,
            name,
            capability: ch.capability,
            value: ch.numericValue,
            unit: ch.unit,
            stateText: ch.stateText
          });
          environmentByRoom[roomKey] = list;
        }
      }
    }

    const energy = this.getEnergyReport({ homeId, period: 'today' });
    const alerts = this.getAlerts({ homeId });

    return {
      homes,
      deviceCount: devices.length,
      activeSwitches,
      switches,
      environmentByRoom,
      energyToday: {
        totalKwh: energy.totalKwh,
        totalLiveWatt: energy.totalLiveWatt,
        estimatedCost: energy.estimatedCost
      },
      alerts
    };
  }

  async listScenes(homeId?: string): Promise<SceneSummary[]> {
    const providers = homeId
      ? this.providerRegistry.getByHomeId(homeId)
      : this.providerRegistry.list();
    const all: SceneSummary[] = [];
    for (const p of providers) {
      if (p.listScenes) {
        const scenes = await p.listScenes();
        all.push(...scenes);
      }
    }
    return all;
  }

  async listRoutines(filter: RoutineFilter = {}): Promise<RoutineSummary[]> {
    const providers = filter.homeId
      ? this.providerRegistry.getByHomeId(filter.homeId)
      : this.providerRegistry.list();
    const all: RoutineSummary[] = [];
    for (const p of providers) {
      if (p.listRoutines) {
        const routines = await p.listRoutines();
        all.push(...routines);
      }
    }

    const devices = this.deviceRepo.listDevices({ homeId: filter.homeId });
    const byDeviceId = new Map<string, DeviceRecord>();
    const byUidKey = new Map<string, DeviceRecord>();
    for (const d of devices) {
      byDeviceId.set(d.deviceId, d);
      const uidPart = d.externalId.split(':').pop();
      if (uidPart) {
        byUidKey.set(`${d.homeId}:${d.provider}:${uidPart}`, d);
      }
    }

    const resolveDevice = (
      homeId: string,
      provider: string,
      deviceId: string | null,
      targetUid: number | null
    ): DeviceRecord | undefined => {
      if (deviceId && byDeviceId.has(deviceId)) {
        return byDeviceId.get(deviceId);
      }
      if (targetUid !== null) {
        return byUidKey.get(`${homeId}:${provider}:${targetUid}`);
      }
      return undefined;
    };

    const enriched = all.map((r) => {
      const actions = r.actions.map((a) => {
        const dev = resolveDevice(r.homeId, r.provider, a.deviceId, a.targetUid);
        if (!dev) return a;
        return {
          ...a,
          deviceId: dev.deviceId,
          deviceAlias: dev.alias || a.deviceAlias || dev.modelName,
          deviceRoom: dev.room || a.deviceRoom
        };
      });

      const triggers = r.triggers?.map((t) => {
        const dev = resolveDevice(r.homeId, r.provider, t.deviceId, t.targetUid);
        if (!dev) return t;
        return {
          ...t,
          deviceId: dev.deviceId,
          deviceAlias: dev.alias || t.deviceAlias || dev.modelName,
          deviceRoom: dev.room || t.deviceRoom
        };
      });

      const base: Omit<RoutineSummary, 'summary'> = {
        ...r,
        actions,
        ...(triggers ? { triggers } : {})
      };
      return {
        ...base,
        summary: buildRoutineSummary(base)
      };
    });

    const q = filter.query?.trim().toLowerCase() ?? '';
    return enriched.filter((r) => {
      if (filter.kind && r.kind !== filter.kind) return false;
      if (filter.enabled !== undefined && r.enabled !== filter.enabled) return false;
      if (!q) return true;
      const haystacks: Array<string | null | undefined> = [
        r.title,
        r.summary,
        r.linkedSceneTitle,
        r.linkedMacroTitle,
        ...r.actions.flatMap((a) => [a.deviceAlias, a.deviceRoom]),
        ...(r.triggers ?? []).flatMap((t) => [t.deviceAlias, t.deviceRoom])
      ];
      return haystacks.some((h) => h && h.toLowerCase().includes(q));
    });
  }

  getHealth(): {
    status: 'ok' | 'degraded';
    timestamp: number;
    providers: ProviderHealthStatus[];
  } {
    const providers = this.providerRegistry.getHealthAll();
    const anyDegraded = providers.some((p) => p.status !== 'healthy');
    return {
      status: anyDegraded ? 'degraded' : 'ok',
      timestamp: Date.now(),
      providers
    };
  }
}
