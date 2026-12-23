import type { AuthRole } from '../config/config.js';

export type Capability =
  | 'switch'
  | 'dimmer'
  | 'power_meter'
  | 'energy_meter'
  | 'temperature'
  | 'humidity'
  | 'illuminance'
  | 'motion'
  | 'contact'
  | 'air_quality'
  | 'uv_index'
  | 'gas_meter'
  | 'water_meter'
  | 'tamper'
  | 'battery'
  | 'smoke'
  | 'co'
  | 'flood'
  | 'heat'
  | 'glass_break'
  | 'siren'
  | 'curtain'
  | 'thermostat'
  | 'door_lock'
  | 'button'
  | 'device_wakeup'
  | 'system'
  | 'unknown';

export type PowerSource = 'ac' | 'battery' | 'unknown';
export type OnlineStatus = 'online' | 'offline' | 'stale' | 'unknown';

export interface AuthPrincipal {
  actorType: 'mcp' | 'dashboard';
  actorName: string;
  role: AuthRole;
  tokenId: string;
}

export interface HomeRecord {
  homeId: string;
  name: string;
  provider: string;
  timezone: string;
  createdAt: number;
}

export interface DeviceIdentity {
  deviceId: string;
  homeId: string;
  provider: string;
  externalId: string;
  powerSource: PowerSource;
}

export interface NormalizedMeterData {
  watt?: number;
  voltage?: number;
  currentMa?: number;
  pf?: number;
  kwh?: number;
}

export interface NormalizedChannelSnapshot {
  channelId: string;
  funcType: number;
  ctrlType: number;
  capability: Capability;
  stateText: string;
  numericValue: number | null;
  unit: string | null;
  basicValue: number | null;
  meter?: NormalizedMeterData;
  rawChannelJson: string;
  lastReportAt: number;
}

export interface NormalizedDeviceSnapshot {
  deviceId: string;
  homeId: string;
  provider: string;
  externalId: string;
  productCode: string | null;
  modelName: string | null;
  suggestedAlias?: string | null;
  suggestedRoom?: string | null;
  powerSource: PowerSource;
  batteryLevel: number | null;
  lowBattery: boolean;
  onlineStatus: OnlineStatus;
  lastSeenAt: number;
  rawMetaJson: string;
  channels: NormalizedChannelSnapshot[];
}

export interface NormalizedEvent {
  eventUid: string;
  deviceId: string;
  homeId: string;
  provider: string;
  externalId: string;
  channelId: string;
  eventCode: string;
  capability: Capability;
  summary: string;
  numericValue: number | null;
  unit: string | null;
  basicValue?: number | null;
  stateText?: string | null;
  batteryLevel?: number | null;
  lowBattery?: boolean;
  powerSource?: PowerSource;
  meter?: NormalizedMeterData;
  rawJson: string;
  occurredAt: number;
  receivedAt: number;
  skipDeviceUpsert?: boolean;
}

export type DeviceCommand =
  | {
      kind: 'switch';
      device: DeviceIdentity;
      channelId: string;
      state: 'on' | 'off';
    }
  | {
      kind: 'dimmer';
      device: DeviceIdentity;
      channelId: string;
      level: number;
    }
  | {
      kind: 'trigger_scene';
      homeId: string;
      sceneTitle: string;
    }
  | {
      kind: 'refresh_state';
      device: DeviceIdentity;
      channelId?: string;
    }
  | {
      kind: 'set_config';
      device: DeviceIdentity;
      paramKey: string;
      value: string | number;
      size: number;
    };

export interface CommandResult {
  status: 'ok' | 'queued' | 'rejected' | 'error';
  respCode?: number;
  message: string;
  updatedSnapshot?: NormalizedDeviceSnapshot | null;
}

export interface ProviderHealthStatus {
  provider: string;
  homeId: string;
  status: 'healthy' | 'degraded' | 'offline';
  lastSyncAt: number | null;
  lastError: string | null;
  details: Record<string, unknown>;
}

export interface EnergyCounterRecord {
  deviceId: string;
  channelId: string;
  lastRawKwh: number;
  offsetKwh: number;
  lifetimeKwh: number;
  resetCount: number;
  lastResetAt: number | null;
  updatedAt: number;
}

export interface EnergySampleRecord {
  id?: number;
  deviceId: string;
  channelId: string;
  watt: number | null;
  voltage: number | null;
  currentMa: number | null;
  pf: number | null;
  rawKwh: number | null;
  deltaKwh: number;
  lifetimeKwh: number | null;
  isResetDetected: boolean;
  sampledAt: number;
}

export interface AuditLogRecord {
  id?: number;
  actorType: 'mcp' | 'dashboard';
  actorName: string;
  deviceId: string | null;
  command: string;
  payloadJson: string;
  resultStatus: 'ok' | 'queued' | 'rejected' | 'error';
  respCode: number | null;
  errorMessage: string | null;
  createdAt: number;
}

export interface AlertItem {
  severity: 'critical' | 'warning' | 'info';
  type:
    | 'low_battery'
    | 'stale_device'
    | 'fail_node'
    | 'inclusion_incomplete'
    | 'weak_rssi'
    | 'tamper'
    | 'power_overload'
    | 'safety_hazard'
    | 'packet_wait'
    | 'meter_reset';
  deviceId: string;
  deviceName: string;
  room: string | null;
  homeId: string;
  message: string;
  detectedAt: number;
  details?: Record<string, unknown>;
}

export interface SceneSummary {
  homeId: string;
  provider: string;
  title: string;
  iconName?: string;
}

export type RoutineKind = 'scene' | 'macro' | 'schedule';

export interface RoutineAction {
  targetUid: number | null;
  channelId: string;
  deviceId: string | null;
  deviceAlias: string | null;
  deviceRoom: string | null;
  value: number | null;
  actionText: string;
}

export interface RoutineTrigger {
  targetUid: number | null;
  channelId: string;
  deviceId: string | null;
  deviceAlias: string | null;
  deviceRoom: string | null;
  operator: string;
  threshold: number | null;
  dataUnit: number | null;
  durationSec: number;
}

export interface RoutineScheduleSpec {
  startHour: number;
  startMinute: number;
  startTime: string;
  endHour: number | null;
  endMinute: number | null;
  endTime: string | null;
  weekdaysBitmask: number;
  weekdays: string[];
  weekdaysLabel: string;
}

export interface RoutineSummary {
  id: string;
  homeId: string;
  provider: string;
  kind: RoutineKind;
  aid: number | null;
  title: string;
  enabled: boolean | null;
  iconName?: string;
  triggerMode?: 'and' | 'or' | null;
  triggerTimeoutMs?: number | null;
  durationSec?: number | null;
  durationType?: 'restore_previous' | 'turn_off' | null;
  triggers?: RoutineTrigger[];
  schedule?: RoutineScheduleSpec;
  linkedMacroTitle?: string | null;
  linkedSceneTitle?: string | null;
  actions: RoutineAction[];
  summary: string;
}

export interface DeviceRecord {
  deviceId: string;
  homeId: string;
  provider: string;
  externalId: string;
  productCode: string | null;
  modelName: string | null;
  alias: string | null;
  room: string | null;
  tags: string[];
  powerSource: PowerSource;
  batteryLevel: number | null;
  lowBattery: boolean;
  onlineStatus: OnlineStatus;
  lastSeenAt: number | null;
  rawMetaJson: string;
  updatedAt: number;
  channels: NormalizedChannelSnapshot[];
  energyCounters: EnergyCounterRecord[];
}
