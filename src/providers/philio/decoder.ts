import type {
  Capability,
  NormalizedChannelSnapshot,
  NormalizedDeviceSnapshot,
  NormalizedEvent,
  NormalizedMeterData,
  OnlineStatus,
  PowerSource,
  RoutineAction,
  RoutineScheduleSpec,
  RoutineSummary,
  RoutineTrigger,
  SceneSummary
} from '../../domain/models.js';
import { toEpochMs } from '../../shared/time.js';
import { normalizeMac, normalizeProductCode } from '../../shared/validation.js';
import {
  EVENT_CODES,
  FUNCTION_TYPES,
  PRODUCT_CODES,
  SENSOR_UNITS,
  functionTypeToCapability
} from './lookup-tables.js';

export interface RawPhilioMeter {
  watt?: number;
  voltage?: number;
  current?: number;
  pf?: number;
  kwh?: number;
}

export interface RawPhilioChannel {
  chid: number;
  name?: string;
  lastbeattime?: string;
  lastbeattime_utc?: number | string;
  basicvalue?: number;
  functype: number;
  ctrltype: number;
  sensorvalue?: number;
  sensorunit?: number;
  sensorstate?: number;
  meter?: RawPhilioMeter;
  type?: number;
  response_time?: number;
  gas?: { cubicmeter?: number };
}

export interface RawPhilioDevice {
  uid: number;
  code?: string;
  battery?: number;
  home_id?: string;
  lasttampertime?: string;
  lasttampertime_utc?: number | string;
  rssi?: number;
  serial?: number;
  channel?: RawPhilioChannel[];
  [key: string]: unknown;
}

export interface RawPhilioEventLogEntry {
  uid: number;
  channelID?: number;
  chid?: number;
  eventCode: number;
  funcType?: number;
  funcName?: string;
  basicValue?: number;
  sensorValue?: number;
  dataUnit?: number;
  battery?: number;
  productCode?: string | number;
  home_id?: string;
  sequence?: number;
  timeStamp?: number;
  timeStamp_ms?: number;
  meter?: RawPhilioMeter;
  [key: string]: unknown;
}

export interface RawPhilioMacroEventEntry {
  name?: string;
  scene?: string;
  sequence?: number;
  timeStamp?: number;
  timeStamp_ms?: number;
  [key: string]: unknown;
}

export interface GatewayMetadata {
  roomByUid: Map<number, string>;
  targetNames: Map<string, string>;
  scenes: SceneSummary[];
  routines: RoutineSummary[];
}

export function normalizeBattery(battery: number | undefined | null): {
  powerSource: PowerSource;
  batteryLevel: number | null;
  lowBattery: boolean;
} {
  if (battery === undefined || battery === null || !Number.isFinite(battery)) {
    return { powerSource: 'unknown', batteryLevel: null, lowBattery: false };
  }
  if (battery === 255) {
    return { powerSource: 'ac', batteryLevel: null, lowBattery: false };
  }
  if (battery === 238) {
    return { powerSource: 'battery', batteryLevel: 0, lowBattery: true };
  }
  if (battery >= 0 && battery <= 100) {
    return {
      powerSource: 'battery',
      batteryLevel: battery,
      lowBattery: battery <= 20
    };
  }
  return { powerSource: 'unknown', batteryLevel: null, lowBattery: false };
}

export function isCorruptedPhilioMeter(raw: RawPhilioMeter | undefined): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const hasImpossiblePf =
    typeof raw.pf === 'number' && Number.isFinite(raw.pf) && raw.pf > 10_000;
  if (!hasImpossiblePf) return false;
  const voltageZero = raw.voltage === undefined || raw.voltage === 0;
  const currentZero = raw.current === undefined || raw.current === 0;
  const wattStuck = raw.watt === undefined || raw.watt <= 1;
  return voltageZero && currentZero && wattStuck;
}

export function decodeMeter(raw: RawPhilioMeter | undefined): NormalizedMeterData | undefined {
  if (!raw || typeof raw !== 'object' || isCorruptedPhilioMeter(raw)) return undefined;
  const out: NormalizedMeterData = {};
  if (
    typeof raw.watt === 'number' &&
    Number.isFinite(raw.watt) &&
    raw.watt >= 0 &&
    raw.watt <= 1_000_000
  ) {
    out.watt = Number((raw.watt * 0.1).toFixed(2));
  }
  if (
    typeof raw.voltage === 'number' &&
    Number.isFinite(raw.voltage) &&
    raw.voltage >= 5_000 &&
    raw.voltage <= 30_000
  ) {
    out.voltage = Number((raw.voltage * 0.01).toFixed(2));
  }
  if (
    typeof raw.current === 'number' &&
    Number.isFinite(raw.current) &&
    raw.current >= 0 &&
    raw.current <= 100_000
  ) {
    out.currentMa = Math.round(raw.current);
  }
  if (
    typeof raw.pf === 'number' &&
    Number.isFinite(raw.pf) &&
    raw.pf >= 0 &&
    raw.pf <= 10_000
  ) {
    out.pf = Number((raw.pf * 0.01).toFixed(2));
  }
  if (typeof raw.kwh === 'number' && Number.isFinite(raw.kwh) && raw.kwh >= 0) {
    out.kwh = Number((raw.kwh * 0.01).toFixed(4));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function decodeSensorValue(
  funcType: number | undefined,
  rawValue: number | undefined,
  dataUnit: number | undefined
): { value: number | null; unit: string | null; label?: string } {
  if (rawValue === undefined || rawValue === null || !Number.isFinite(rawValue)) {
    return { value: null, unit: null };
  }

  // Temperature (funcType 11 or 34)
  if (funcType === 11 || funcType === 34 || dataUnit === 1 || dataUnit === 2) {
    if (dataUnit === 2) {
      const fahrenheit = rawValue * 0.1;
      const celsius = Number((((fahrenheit - 32) * 5) / 9).toFixed(1));
      return { value: celsius, unit: '°C' };
    }
    return { value: Number((rawValue * 0.1).toFixed(1)), unit: '°C' };
  }

  // Illumination (funcType 12)
  if (funcType === 12) {
    if (dataUnit === 3) {
      return { value: rawValue, unit: '%' };
    }
    return { value: rawValue, unit: 'lux' };
  }

  if (dataUnit !== undefined && SENSOR_UNITS[dataUnit]) {
    const u = SENSOR_UNITS[dataUnit]!;
    const scaled = Number((rawValue * u.scale).toFixed(4));
    let label: string | undefined;
    if (funcType === 19 || dataUnit === 10) label = 'eCO2';
    else if (funcType === 37 || dataUnit === 11) label = 'TVOC';
    else if (funcType === 51) label = 'PM2.5';
    else if (funcType === 53) label = 'PM10';
    else if (funcType === 54) label = 'PM4.0';
    else if (funcType === 55) label = 'PM1.0';
    else if (funcType === 40 || dataUnit === 12) label = 'UV';
    else if (funcType === 52 || dataUnit === 14) label = 'Gas';
    return { value: scaled, unit: u.unit, label };
  }

  // Fallback by funcType when sensorunit is omitted
  if (funcType === 15) return { value: rawValue, unit: '%' };
  if (funcType === 19) return { value: rawValue, unit: 'ppm', label: 'eCO2' };
  if (funcType === 37) return { value: rawValue, unit: 'ppbv', label: 'TVOC' };
  if (funcType === 40) return { value: rawValue, unit: 'UVI', label: 'UV' };
  if (funcType === 51 || funcType === 53 || funcType === 54 || funcType === 55) {
    return { value: rawValue, unit: 'µg/m³' };
  }
  if (funcType === 52) return { value: rawValue, unit: '0.001 dm³', label: 'Gas' };

  return { value: rawValue, unit: null };
}

export function sanitizeGatewayLabel(raw: string | undefined | null): string {
  if (!raw) return '';
  return raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

const WEEKDAY_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const WEEKDAY_ZH = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'] as const;

function pad2(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

function decodeActionText(value: number | null): string {
  if (value === null) return 'execute';
  if (value === 255) return 'on';
  if (value === 0) return 'off';
  if (value >= 1 && value <= 100) return `${value}%`;
  return String(value);
}

function decodeWeekdays(bitmaskRaw: unknown): {
  weekdaysBitmask: number;
  weekdays: string[];
  weekdaysLabel: string;
} {
  const mask =
    typeof bitmaskRaw === 'number' && Number.isFinite(bitmaskRaw) ? bitmaskRaw & 0x7f : 0;
  const weekdays: string[] = [];
  const zhDays: string[] = [];
  for (let i = 0; i < 7; i++) {
    if ((mask & (1 << i)) !== 0) {
      weekdays.push(WEEKDAY_EN[i]!);
      zhDays.push(WEEKDAY_ZH[i]!);
    }
  }
  let weekdaysLabel: string;
  if (mask === 127) weekdaysLabel = '每天';
  else if (mask === 62) weekdaysLabel = '平日 (一～五)';
  else if (mask === 65) weekdaysLabel = '週末 (六、日)';
  else if (mask === 0) weekdaysLabel = '不重複';
  else weekdaysLabel = zhDays.join('、');

  return { weekdaysBitmask: mask, weekdays, weekdaysLabel };
}

function parseScheduleSpec(obj: Record<string, unknown>): RoutineScheduleSpec {
  const startHour =
    typeof obj.start_hour === 'number' && Number.isFinite(obj.start_hour) && obj.start_hour >= 0
      ? Math.floor(obj.start_hour)
      : 0;
  const startMinute =
    typeof obj.start_minute === 'number' &&
    Number.isFinite(obj.start_minute) &&
    obj.start_minute >= 0
      ? Math.floor(obj.start_minute)
      : 0;
  const endHour =
    typeof obj.end_hour === 'number' && Number.isFinite(obj.end_hour) && obj.end_hour >= 0
      ? Math.floor(obj.end_hour)
      : null;
  const endMinute =
    typeof obj.end_minute === 'number' && Number.isFinite(obj.end_minute) && obj.end_minute >= 0
      ? Math.floor(obj.end_minute)
      : null;
  const endTime =
    endHour !== null && endMinute !== null ? `${pad2(endHour)}:${pad2(endMinute)}` : null;

  return {
    startHour,
    startMinute,
    startTime: `${pad2(startHour)}:${pad2(startMinute)}`,
    endHour,
    endMinute,
    endTime,
    ...decodeWeekdays(obj.weekdays)
  };
}

function parseRoutineTarget(
  rawTarget: unknown,
  roomByUid: Map<number, string>,
  targetNames: Map<string, string>,
  validMac: string | null
): {
  targetUid: number | null;
  channelId: string;
  deviceId: string | null;
  deviceAlias: string | null;
  deviceRoom: string | null;
} {
  if (!rawTarget || typeof rawTarget !== 'object') {
    return {
      targetUid: null,
      channelId: '0',
      deviceId: null,
      deviceAlias: null,
      deviceRoom: null
    };
  }
  const t = rawTarget as Record<string, unknown>;
  const dev = typeof t.dev === 'number' && Number.isFinite(t.dev) ? t.dev : null;
  const ch = typeof t.ch === 'number' && Number.isFinite(t.ch) ? t.ch : 0;
  const ifId = typeof t.if === 'number' && Number.isFinite(t.if) ? t.if : 256;
  const channelId = String(ch);
  const targetName =
    dev !== null
      ? (targetNames.get(`${ifId}.${dev}.${ch}`) ?? targetNames.get(`${ifId}.${dev}.0`) ?? null)
      : null;
  const room = dev !== null ? (roomByUid.get(dev) ?? null) : null;
  const deviceId = dev !== null && validMac ? `philio:${validMac}:${dev}` : null;

  return {
    targetUid: dev,
    channelId,
    deviceId,
    deviceAlias: targetName,
    deviceRoom: room
  };
}

function parseSceneComps(
  rawComps: unknown,
  roomByUid: Map<number, string>,
  targetNames: Map<string, string>,
  validMac: string | null
): RoutineAction[] {
  if (!Array.isArray(rawComps)) return [];
  const actions: RoutineAction[] = [];
  for (const comp of rawComps) {
    if (!comp || typeof comp !== 'object') continue;
    const c = comp as Record<string, unknown>;
    const target = parseRoutineTarget(c.target, roomByUid, targetNames, validMac);
    const value =
      typeof c.value === 'number' && Number.isFinite(c.value) ? c.value : null;
    actions.push({
      ...target,
      value,
      actionText: decodeActionText(value)
    });
  }
  return actions;
}

function parseMacroTriggers(
  rawTriggers: unknown,
  roomByUid: Map<number, string>,
  targetNames: Map<string, string>,
  validMac: string | null
): RoutineTrigger[] {
  if (!Array.isArray(rawTriggers)) return [];
  const triggers: RoutineTrigger[] = [];
  for (const trig of rawTriggers) {
    if (!trig || typeof trig !== 'object') continue;
    const tr = trig as Record<string, unknown>;
    const target = parseRoutineTarget(tr.target, roomByUid, targetNames, validMac);
    const operator = typeof tr.op === 'string' ? tr.op : '';
    const threshold =
      typeof tr.threshold === 'number' && Number.isFinite(tr.threshold) ? tr.threshold : null;
    const dataUnit =
      typeof tr.dataunit === 'number' && Number.isFinite(tr.dataunit) ? tr.dataunit : null;
    const durationSec =
      typeof tr.duration === 'number' && Number.isFinite(tr.duration) ? tr.duration : 0;
    triggers.push({
      ...target,
      operator,
      threshold,
      dataUnit,
      durationSec
    });
  }
  return triggers;
}

export function buildRoutineSummary(routine: Omit<RoutineSummary, 'summary'>): string {
  const parts: string[] = [];
  if (routine.kind === 'schedule' && routine.schedule) {
    const timeRange = routine.schedule.endTime
      ? `${routine.schedule.startTime}–${routine.schedule.endTime}`
      : routine.schedule.startTime;
    parts.push(`${routine.schedule.weekdaysLabel} ${timeRange}`);
  } else if (routine.kind === 'macro') {
    const triggers = routine.triggers ?? [];
    if (triggers.length > 0) {
      const mode = routine.triggerMode === 'and' ? ' AND ' : routine.triggerMode === 'or' ? ' OR ' : ', ';
      const trigText = triggers
        .map((t) => {
          const target = t.deviceAlias || (t.targetUid !== null ? `UID ${t.targetUid}` : 'device');
          const cond = `${t.operator}${t.threshold !== null ? ` ${t.threshold}` : ''}`.trim();
          return cond ? `${target} ${cond}` : target;
        })
        .join(mode);
      parts.push(`When ${trigText}`);
    }
  } else if (routine.kind === 'scene') {
    parts.push('Manual scene');
  }

  if (routine.actions.length > 0) {
    const actionText = routine.actions
      .map((a) => {
        const target = a.deviceAlias || (a.targetUid !== null ? `UID ${a.targetUid}` : 'device');
        const label =
          a.actionText === 'on'
            ? 'ON'
            : a.actionText === 'off'
              ? 'OFF'
              : a.actionText;
        return `${target} → ${label}`;
      })
      .join(', ');
    parts.push(actionText);
  } else if (routine.linkedMacroTitle) {
    parts.push(`Macro: ${routine.linkedMacroTitle}`);
  } else if (routine.linkedSceneTitle) {
    parts.push(`Scene: ${routine.linkedSceneTitle}`);
  }

  if (routine.enabled === false) {
    parts.push('[已停用]');
  }

  return parts.join(' · ') || routine.title;
}

export function parseJsonGetAllMetadata(
  raw: unknown,
  homeId: string,
  gatewayMac?: string
): GatewayMetadata {
  const roomByUid = new Map<number, string>();
  const targetNames = new Map<string, string>();
  const scenes: SceneSummary[] = [];
  const routines: RoutineSummary[] = [];

  if (!raw || typeof raw !== 'object') {
    return { roomByUid, targetNames, scenes, routines };
  }
  const data = raw as Record<string, unknown>;
  const normalizedMac = gatewayMac ? normalizeMac(gatewayMac) : '';
  const validMac = normalizedMac && normalizedMac !== '000000000000' ? normalizedMac : null;

  if (Array.isArray(data.rooms)) {
    for (const r of data.rooms) {
      if (!r || typeof r !== 'object') continue;
      const roomObj = r as Record<string, unknown>;
      const title = typeof roomObj.title === 'string' ? sanitizeGatewayLabel(roomObj.title) : '';
      if (!title || !Array.isArray(roomObj.targets)) continue;
      for (const t of roomObj.targets) {
        if (t && typeof t === 'object' && typeof (t as { dev?: unknown }).dev === 'number') {
          roomByUid.set((t as { dev: number }).dev, title);
        }
      }
    }
  }

  if (data.targetNames && typeof data.targetNames === 'object' && !Array.isArray(data.targetNames)) {
    for (const [key, val] of Object.entries(data.targetNames as Record<string, unknown>)) {
      if (typeof val === 'string') {
        const cleaned = sanitizeGatewayLabel(val);
        if (cleaned !== '') {
          targetNames.set(key, cleaned);
        }
      }
    }
  }

  const sceneByTitle = new Map<string, RoutineSummary>();
  if (Array.isArray(data.scenes)) {
    for (let i = 0; i < data.scenes.length; i++) {
      const s = data.scenes[i];
      if (!s || typeof s !== 'object') continue;
      const sceneObj = s as Record<string, unknown>;
      const title = typeof sceneObj.title === 'string' ? sanitizeGatewayLabel(sceneObj.title) : '';
      if (!title) continue;
      const iconName = typeof sceneObj.icon_name === 'string' ? sceneObj.icon_name : undefined;
      scenes.push({
        homeId,
        provider: 'philio',
        title,
        iconName
      });

      const aid =
        typeof sceneObj.aid === 'number' && Number.isFinite(sceneObj.aid) ? sceneObj.aid : null;
      const actions = parseSceneComps(sceneObj.comps, roomByUid, targetNames, validMac);
      const base: Omit<RoutineSummary, 'summary'> = {
        id: `philio:${homeId}:scene:${aid ?? i}:${title}`,
        homeId,
        provider: 'philio',
        kind: 'scene',
        aid,
        title,
        enabled: null,
        iconName,
        actions
      };
      const routine: RoutineSummary = {
        ...base,
        summary: buildRoutineSummary(base)
      };
      routines.push(routine);
      sceneByTitle.set(title, routine);
    }
  }

  const macroByTitle = new Map<string, RoutineSummary>();
  if (Array.isArray(data.macros)) {
    for (let i = 0; i < data.macros.length; i++) {
      const m = data.macros[i];
      if (!m || typeof m !== 'object') continue;
      const macroObj = m as Record<string, unknown>;
      const title = typeof macroObj.title === 'string' ? sanitizeGatewayLabel(macroObj.title) : '';
      if (!title) continue;
      const aid =
        typeof macroObj.aid === 'number' && Number.isFinite(macroObj.aid) ? macroObj.aid : null;
      const iconName = typeof macroObj.icon_name === 'string' ? macroObj.icon_name : undefined;
      const triggers = parseMacroTriggers(macroObj.triggers, roomByUid, targetNames, validMac);
      const triggerTimeoutMs =
        typeof macroObj.trigger_timeout === 'number' && Number.isFinite(macroObj.trigger_timeout)
          ? macroObj.trigger_timeout
          : 0;
      const triggerMode: 'and' | 'or' | null =
        triggers.length > 1 ? (triggerTimeoutMs > 0 ? 'and' : 'or') : null;
      const durationSec =
        typeof macroObj.duration === 'number' && Number.isFinite(macroObj.duration)
          ? macroObj.duration
          : 0;
      const durationType =
        macroObj.duration_type === 1
          ? 'turn_off'
          : macroObj.duration_type === 0
            ? 'restore_previous'
            : null;

      let linkedSceneTitle: string | null = null;
      let actions: RoutineAction[] = [];
      if (typeof macroObj.scene === 'string') {
        const refTitle = sanitizeGatewayLabel(macroObj.scene);
        if (refTitle) {
          linkedSceneTitle = refTitle;
          actions = sceneByTitle.get(refTitle)?.actions.map((a) => ({ ...a })) ?? [];
        }
      } else if (macroObj.scene && typeof macroObj.scene === 'object') {
        const sceneObj = macroObj.scene as Record<string, unknown>;
        const inlineTitle =
          typeof sceneObj.title === 'string' ? sanitizeGatewayLabel(sceneObj.title) : '';
        if (inlineTitle) linkedSceneTitle = inlineTitle;
        actions = parseSceneComps(sceneObj.comps, roomByUid, targetNames, validMac);
      }

      const base: Omit<RoutineSummary, 'summary'> = {
        id: `philio:${homeId}:macro:${aid ?? i}:${title}`,
        homeId,
        provider: 'philio',
        kind: 'macro',
        aid,
        title,
        enabled: Boolean(macroObj.enabled),
        iconName,
        triggerMode,
        triggerTimeoutMs,
        durationSec,
        durationType,
        triggers,
        linkedSceneTitle,
        actions
      };
      const routine: RoutineSummary = {
        ...base,
        summary: buildRoutineSummary(base)
      };
      routines.push(routine);
      macroByTitle.set(title, routine);
    }
  }

  if (Array.isArray(data.schedules)) {
    for (let i = 0; i < data.schedules.length; i++) {
      const s = data.schedules[i];
      if (!s || typeof s !== 'object') continue;
      const schedObj = s as Record<string, unknown>;
      const title = typeof schedObj.title === 'string' ? sanitizeGatewayLabel(schedObj.title) : '';
      if (!title) continue;
      const aid =
        typeof schedObj.aid === 'number' && Number.isFinite(schedObj.aid) ? schedObj.aid : null;
      const iconName = typeof schedObj.icon_name === 'string' ? schedObj.icon_name : undefined;
      const schedule = parseScheduleSpec(schedObj);

      let linkedMacroTitle: string | null = null;
      let linkedSceneTitle: string | null = null;
      let triggers: RoutineTrigger[] | undefined;
      let triggerMode: 'and' | 'or' | null = null;
      let triggerTimeoutMs: number | null = null;
      let durationSec: number | null = null;
      let durationType: 'restore_previous' | 'turn_off' | null = null;
      let actions: RoutineAction[] = [];

      if (typeof schedObj.macro === 'string') {
        const refTitle = sanitizeGatewayLabel(schedObj.macro);
        if (refTitle) {
          linkedMacroTitle = refTitle;
          const refMacro = macroByTitle.get(refTitle);
          if (refMacro) {
            actions = refMacro.actions.map((a) => ({ ...a }));
            triggers = refMacro.triggers?.map((t) => ({ ...t }));
            triggerMode = refMacro.triggerMode ?? null;
            triggerTimeoutMs = refMacro.triggerTimeoutMs ?? null;
            durationSec = refMacro.durationSec ?? null;
            durationType = refMacro.durationType ?? null;
            linkedSceneTitle = refMacro.linkedSceneTitle ?? null;
          }
        }
      } else if (schedObj.macro && typeof schedObj.macro === 'object') {
        const macroObj = schedObj.macro as Record<string, unknown>;
        if (typeof macroObj.duration === 'number' && Number.isFinite(macroObj.duration)) {
          durationSec = macroObj.duration;
        }
        if (macroObj.duration_type === 1) durationType = 'turn_off';
        else if (macroObj.duration_type === 0) durationType = 'restore_previous';

        if (typeof macroObj.trigger_timeout === 'number' && Number.isFinite(macroObj.trigger_timeout)) {
          triggerTimeoutMs = macroObj.trigger_timeout;
        }
        if (Array.isArray(macroObj.triggers) && macroObj.triggers.length > 0) {
          triggers = parseMacroTriggers(macroObj.triggers, roomByUid, targetNames, validMac);
          triggerMode =
            triggers.length > 1 ? ((triggerTimeoutMs ?? 0) > 0 ? 'and' : 'or') : null;
        }
        if (typeof macroObj.scene === 'string') {
          const refSceneTitle = sanitizeGatewayLabel(macroObj.scene);
          if (refSceneTitle) {
            linkedSceneTitle = refSceneTitle;
            actions = sceneByTitle.get(refSceneTitle)?.actions.map((a) => ({ ...a })) ?? [];
          }
        } else if (macroObj.scene && typeof macroObj.scene === 'object') {
          const sceneObj = macroObj.scene as Record<string, unknown>;
          const inlineTitle =
            typeof sceneObj.title === 'string' ? sanitizeGatewayLabel(sceneObj.title) : '';
          if (inlineTitle) linkedSceneTitle = inlineTitle;
          actions = parseSceneComps(sceneObj.comps, roomByUid, targetNames, validMac);
        }
      }

      const base: Omit<RoutineSummary, 'summary'> = {
        id: `philio:${homeId}:schedule:${aid ?? i}:${title}`,
        homeId,
        provider: 'philio',
        kind: 'schedule',
        aid,
        title,
        enabled: Boolean(schedObj.enabled),
        iconName,
        triggerMode,
        triggerTimeoutMs,
        durationSec,
        durationType,
        ...(triggers ? { triggers } : {}),
        schedule,
        linkedMacroTitle,
        linkedSceneTitle,
        actions
      };
      routines.push({
        ...base,
        summary: buildRoutineSummary(base)
      });
    }
  }

  return { roomByUid, targetNames, scenes, routines };
}

export const PLUG_IN_SWITCH_PRODUCT_CODES = new Set<string>(['01010128']);

export function parseChannelLastBeatMs(
  rawDevice: RawPhilioDevice,
  channelId?: string
): number | null {
  const rawChannels = Array.isArray(rawDevice.channel) ? rawDevice.channel : [];
  const targets =
    channelId !== undefined
      ? rawChannels.filter((c) => String(c.chid ?? 0) === channelId)
      : rawChannels;

  let maxMs: number | null = null;
  for (const ch of targets) {
    const rawBeat = ch.lastbeattime_utc ?? ch.lastbeattime;
    const ms = toEpochMs(rawBeat, 0);
    if (ms > 0 && (maxMs === null || ms > maxMs)) {
      maxMs = ms;
    }
  }
  return maxMs;
}

export function parsePlugInReportIntervalMs(
  param1Raw: number | null,
  param2Raw: number | null,
  fallbackMs = 3_600_000
): number {
  const candidates: number[] = [];
  if (param1Raw !== null && Number.isFinite(param1Raw) && param1Raw > 0) {
    candidates.push(param1Raw * 5_000);
  }
  if (param2Raw !== null && Number.isFinite(param2Raw) && param2Raw > 0) {
    candidates.push(param2Raw * 600_000);
  }
  if (candidates.length === 0) {
    return fallbackMs;
  }
  return Math.max(60_000, Math.min(...candidates));
}

export function decodeDeviceSnapshot(params: {
  gatewayMac: string;
  interfaceUid?: number;
  homeId: string;
  rawDevice: RawPhilioDevice;
  metadata?: GatewayMetadata;
  importNames?: boolean;
  nowMs?: number;
  onlineStatus?: OnlineStatus;
  extraMeta?: Record<string, unknown>;
}): NormalizedDeviceSnapshot {
  const now = params.nowMs ?? Date.now();
  const onlineStatus: OnlineStatus = params.onlineStatus ?? 'online';
  const mac = normalizeMac(params.gatewayMac);
  const uid = params.rawDevice.uid;
  const externalId = `${mac}:${uid}`;
  const deviceId = `philio:${externalId}`;
  const productCode = normalizeProductCode(params.rawDevice.code) ?? null;
  const modelName = productCode ? (PRODUCT_CODES[productCode] ?? `Philio (${productCode})`) : null;
  const bat = normalizeBattery(params.rawDevice.battery);

  const rawChannels = Array.isArray(params.rawDevice.channel) ? params.rawDevice.channel : [];
  const hasNonZero = rawChannels.some((c) => (c.functype ?? 0) !== 0 || (c.ctrltype ?? 0) !== 0);
  const usableChannels = hasNonZero
    ? rawChannels.filter((c) => (c.functype ?? 0) !== 0 || (c.ctrltype ?? 0) !== 0)
    : rawChannels;

  let latestReportAt = toEpochMs(
    params.rawDevice.lasttampertime_utc ?? params.rawDevice.lasttampertime,
    0
  );

  const channels: NormalizedChannelSnapshot[] = usableChannels.map((ch) => {
    const capability = functionTypeToCapability(ch.functype ?? 0, ch.ctrltype ?? 0);
    const decodedMeter = decodeMeter(ch.meter);
    const meter = onlineStatus === 'offline' ? undefined : decodedMeter;
    const rawBeatAt = toEpochMs(ch.lastbeattime_utc ?? ch.lastbeattime, 0);
    const reportAt = rawBeatAt > 0 ? rawBeatAt : latestReportAt > 0 ? latestReportAt : now;
    if (rawBeatAt > latestReportAt) latestReportAt = rawBeatAt;

    let stateText = '';
    let numericValue: number | null = null;
    let unit: string | null = null;

    if (capability === 'switch') {
      stateText = (ch.basicvalue ?? 0) > 0 ? 'on' : 'off';
      if (decodedMeter?.watt !== undefined) {
        numericValue = decodedMeter.watt;
        unit = 'W';
      } else {
        numericValue = (ch.basicvalue ?? 0) > 0 ? 1 : 0;
      }
    } else if (capability === 'dimmer') {
      const level = Math.max(0, Math.min(100, ch.basicvalue ?? 0));
      stateText = level > 0 ? `${level}%` : 'off';
      numericValue = level;
      unit = '%';
    } else if (capability === 'contact') {
      const isOpen = (ch.basicvalue ?? ch.sensorstate ?? 0) > 0;
      stateText = isOpen ? 'open' : 'closed';
      numericValue = isOpen ? 1 : 0;
    } else if (capability === 'motion') {
      const triggered = (ch.basicvalue ?? ch.sensorstate ?? 0) > 0;
      stateText = triggered ? 'triggered' : 'idle';
      numericValue = triggered ? 1 : 0;
    } else if (capability === 'power_meter' && decodedMeter) {
      numericValue = decodedMeter.watt ?? decodedMeter.kwh ?? null;
      unit = decodedMeter.watt !== undefined ? 'W' : decodedMeter.kwh !== undefined ? 'kWh' : null;
      stateText = numericValue !== null && unit ? `${numericValue} ${unit}` : 'meter';
    } else {
      const decoded = decodeSensorValue(ch.functype, ch.sensorvalue, ch.sensorunit);
      numericValue = decoded.value;
      unit = decoded.unit;
      if (numericValue !== null) {
        stateText = `${decoded.label ? `${decoded.label} ` : ''}${numericValue}${unit ? ` ${unit}` : ''}`.trim();
      } else if (ch.gas?.cubicmeter !== undefined) {
        numericValue = ch.gas.cubicmeter;
        unit = 'm³';
        stateText = `${numericValue} m³`;
      } else {
        stateText = sanitizeGatewayLabel(ch.name) || FUNCTION_TYPES[ch.functype] || 'unknown';
      }
    }

    return {
      channelId: String(ch.chid ?? 0),
      funcType: ch.functype ?? 0,
      ctrlType: ch.ctrltype ?? 0,
      capability,
      stateText,
      numericValue,
      unit,
      basicValue: ch.basicvalue ?? null,
      meter,
      rawChannelJson: JSON.stringify(ch),
      lastReportAt: reportAt
    };
  });

  // Optional suggested alias/room from network.cgi?jsongetall (never overwrites local alias/room)
  let suggestedAlias: string | null = null;
  let suggestedRoom: string | null = null;
  if (params.importNames !== false && params.metadata) {
    suggestedRoom = params.metadata.roomByUid.get(uid) ?? null;
    const ifaceUid = params.interfaceUid ?? 256;
    const firstChId = channels[0]?.channelId ?? '0';
    suggestedAlias =
      params.metadata.targetNames.get(`${ifaceUid}.${uid}.${firstChId}`) ??
      params.metadata.targetNames.get(`${ifaceUid}.${uid}.0`) ??
      null;
  }

  const rawMeta = {
    uid,
    mac,
    home_id: params.rawDevice.home_id ?? null,
    rssi: params.rawDevice.rssi ?? null,
    serial: params.rawDevice.serial ?? null,
    lasttampertime_utc: params.rawDevice.lasttampertime_utc ?? null,
    ...(params.extraMeta ?? {})
  };

  const effectiveLastSeenAt = latestReportAt > 0 ? latestReportAt : now;

  return {
    deviceId,
    homeId: params.homeId,
    provider: 'philio',
    externalId,
    productCode,
    modelName,
    suggestedAlias,
    suggestedRoom,
    powerSource: bat.powerSource,
    batteryLevel: bat.batteryLevel,
    lowBattery: bat.lowBattery,
    onlineStatus,
    lastSeenAt: effectiveLastSeenAt,
    rawMetaJson: JSON.stringify(rawMeta),
    channels
  };
}

export function decodeEventLogEntry(params: {
  gatewayMac: string;
  homeId: string;
  entry: RawPhilioEventLogEntry;
  receivedAtMs?: number;
}): NormalizedEvent {
  const receivedAt = params.receivedAtMs ?? Date.now();
  const mac = normalizeMac(params.gatewayMac);
  const entry = params.entry;
  const uid = entry.uid;
  const channelId = String(entry.channelID ?? entry.chid ?? 0);
  const externalId = `${mac}:${uid}`;
  const deviceId = `philio:${externalId}`;
  const eventCodeNum = Number(entry.eventCode);
  const eventCodeStr = String(entry.eventCode);
  const seq = entry.sequence ?? 0;

  let occurredAt = toEpochMs(entry.timeStamp, receivedAt);
  if (typeof entry.timeStamp_ms === 'number' && entry.timeStamp_ms >= 0 && entry.timeStamp_ms < 1000) {
    occurredAt += entry.timeStamp_ms;
  }

  const bat = normalizeBattery(entry.battery);
  const known = EVENT_CODES[eventCodeNum];
  const isMeterEvent =
    eventCodeNum === 4804 ||
    eventCodeNum === 4810 ||
    eventCodeNum === 4811 ||
    eventCodeNum === 4812 ||
    eventCodeNum === 4121;
  let capability: Capability = known?.capability ?? 'unknown';
  let summary = known?.description ?? `unknown_${eventCodeStr}`;
  let numericValue: number | null = null;
  let unit: string | null = null;
  let stateText: string | null = null;
  let meter = isMeterEvent ? decodeMeter(entry.meter) : undefined;

  if (eventCodeNum === 4101) {
    stateText = 'triggered';
    numericValue = 1;
    summary = 'PIR motion triggered';
  } else if (eventCodeNum === 4119) {
    capability = 'motion';
    stateText = 'idle';
    numericValue = 0;
    summary = 'Trigger cleared / idle';
  } else if (eventCodeNum === 4102) {
    stateText = 'open';
    numericValue = 1;
    summary = 'Door/window opened';
  } else if (eventCodeNum === 4103) {
    stateText = 'closed';
    numericValue = 0;
    summary = 'Door/window closed';
  } else if (eventCodeNum === 4002) {
    stateText = 'low_battery';
    summary = 'Low battery warning';
  } else if (eventCodeNum === 5010) {
    capability = 'device_wakeup';
    stateText = 'wakeup';
    summary = 'Device wakeup';
  } else if (eventCodeNum === 1008) {
    capability = 'system';
    stateText = 'inclusion_incomplete';
    summary = 'Device added not complete (1008)';
  } else if (
    eventCodeNum === 4801 ||
    eventCodeNum === 4802 ||
    eventCodeNum === 4803 ||
    eventCodeNum === 4805 ||
    eventCodeNum === 4806 ||
    eventCodeNum === 4807 ||
    eventCodeNum === 4808 ||
    eventCodeNum === 4809 ||
    eventCodeNum === 4813
  ) {
    const inferredFuncType =
      entry.funcType ??
      (eventCodeNum === 4801
        ? 11
        : eventCodeNum === 4802
          ? 12
          : eventCodeNum === 4803
            ? 15
            : eventCodeNum === 4805
              ? 19
              : eventCodeNum === 4806
                ? 37
                : eventCodeNum === 4807
                  ? 40
                  : eventCodeNum === 4808
                    ? 51
                    : eventCodeNum === 4809
                      ? 52
                      : undefined);

    const decoded = decodeSensorValue(inferredFuncType, entry.sensorValue, entry.dataUnit);
    numericValue = decoded.value;
    unit = decoded.unit;
    if (numericValue !== null) {
      stateText = `${numericValue}${unit ? ` ${unit}` : ''}`;
      summary = `${known?.description ?? 'Sensor report'}: ${stateText}`;
    }
  } else if (isMeterEvent) {
    if (isCorruptedPhilioMeter(entry.meter)) {
      meter = undefined;
      numericValue = null;
      unit = null;
      stateText = null;
      summary = `${known?.description ?? 'Meter'}: ignored corrupted gateway meter payload`;
    } else if (meter) {
      numericValue = meter.watt ?? meter.kwh ?? meter.voltage ?? meter.currentMa ?? meter.pf ?? null;
      unit =
        meter.watt !== undefined
          ? 'W'
          : meter.kwh !== undefined
            ? 'kWh'
            : meter.voltage !== undefined
              ? 'V'
              : meter.currentMa !== undefined
                ? 'mA'
                : meter.pf !== undefined
                  ? '%'
                  : null;
      stateText = numericValue !== null && unit ? `${numericValue} ${unit}` : 'meter';
      summary = `${known?.description ?? 'Meter'}: ${stateText}`;
    } else if (entry.meter === undefined && entry.sensorValue !== undefined) {
      const decoded = decodeSensorValue(22, entry.sensorValue, entry.dataUnit);
      numericValue = decoded.value;
      unit = decoded.unit;
      stateText = numericValue !== null && unit ? `${numericValue} ${unit}` : null;
      summary = `${known?.description ?? 'Meter'}: ${stateText ?? entry.sensorValue}`;
      if (
        eventCodeNum === 4810 &&
        numericValue !== null &&
        numericValue >= 50 &&
        numericValue <= 300
      ) {
        meter = { voltage: numericValue };
      } else if (eventCodeNum === 4811 && numericValue !== null && numericValue >= 0) {
        meter = { currentMa: numericValue };
      } else if (
        eventCodeNum === 4812 &&
        numericValue !== null &&
        numericValue >= 0 &&
        numericValue <= 100
      ) {
        meter = { pf: numericValue };
      } else if (eventCodeNum === 4804 && entry.dataUnit === 5 && numericValue !== null && numericValue >= 0) {
        meter = { watt: numericValue };
      } else if (eventCodeNum === 4804 && entry.dataUnit === 9 && numericValue !== null && numericValue >= 0) {
        meter = { kwh: numericValue };
      }
    }
  } else if (
    eventCodeNum === 5001 ||
    eventCodeNum === 5002 ||
    eventCodeNum === 5102 ||
    eventCodeNum === 9999
  ) {
    if (entry.funcType === 24 || entry.funcType === 30) {
      capability = 'dimmer';
      const lvl = Math.max(0, Math.min(100, entry.basicValue ?? 0));
      numericValue = lvl;
      unit = '%';
      stateText = lvl > 0 ? `${lvl}%` : 'off';
    } else {
      capability = 'switch';
      const isOn = (entry.basicValue ?? 0) > 0;
      numericValue = isOn ? 1 : 0;
      stateText = isOn ? 'on' : 'off';
    }
    summary = `${known?.description ?? 'Switch update'}: ${stateText}`;
  } else if (!known) {
    capability = 'unknown';
    summary = `unknown_${eventCodeStr}`;
  }

  const productCode = normalizeProductCode(entry.productCode);
  const eventUid = `philio:${mac}:${uid}:${channelId}:${seq}:${entry.timeStamp ?? occurredAt}:${eventCodeStr}`;

  return {
    eventUid,
    deviceId,
    homeId: params.homeId,
    provider: 'philio',
    externalId,
    channelId,
    eventCode: eventCodeStr,
    capability,
    summary,
    numericValue,
    unit,
    basicValue: entry.basicValue ?? null,
    stateText,
    batteryLevel: bat.powerSource === 'battery' ? bat.batteryLevel : null,
    lowBattery: eventCodeNum === 4002 ? true : bat.lowBattery,
    powerSource: bat.powerSource,
    meter,
    rawJson: JSON.stringify({ ...entry, _mac: mac, _productCodeHex: productCode }),
    occurredAt,
    receivedAt
  };
}

export function decodeMacroEventEntry(params: {
  gatewayMac: string;
  homeId: string;
  entry: RawPhilioMacroEventEntry;
  receivedAtMs?: number;
}): NormalizedEvent {
  const receivedAt = params.receivedAtMs ?? Date.now();
  const mac = normalizeMac(params.gatewayMac);
  const entry = params.entry;
  const seq = typeof entry.sequence === 'number' ? entry.sequence : 0;
  let occurredAt = toEpochMs(entry.timeStamp, receivedAt);
  if (typeof entry.timeStamp_ms === 'number' && entry.timeStamp_ms >= 0 && entry.timeStamp_ms < 1000) {
    occurredAt += entry.timeStamp_ms;
  }

  const name = typeof entry.name === 'string' ? sanitizeGatewayLabel(entry.name) : '';
  const scene = typeof entry.scene === 'string' ? sanitizeGatewayLabel(entry.scene) : '';
  const summary = `Routine triggered: ${name || 'Unnamed'}${scene ? ` (scene: ${scene})` : ''}`;
  const eventUid = `philio:${mac}:macro:${seq}:${entry.timeStamp ?? occurredAt}:${name || 'unknown'}`;

  return {
    eventUid,
    deviceId: `philio:${mac}:gateway`,
    homeId: params.homeId,
    provider: 'philio',
    externalId: `${mac}:gateway`,
    channelId: 'macro',
    eventCode: 'macro_triggered',
    capability: 'system',
    summary,
    numericValue: null,
    unit: null,
    stateText: name || 'triggered',
    rawJson: JSON.stringify({ ...entry, _mac: mac, _type: 'macroEventLog' }),
    occurredAt,
    receivedAt,
    skipDeviceUpsert: true
  };
}
