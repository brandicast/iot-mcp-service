import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadCoreConfig } from '../config/config.js';
import { PhilioCgiClient } from '../providers/philio/cgi-client.js';
import { loadPhilioConfig } from '../providers/philio/config.js';
import {
  decodeDeviceSnapshot,
  isCorruptedPhilioMeter,
  parseJsonGetAllMetadata,
  type RawPhilioEventLogEntry
} from '../providers/philio/decoder.js';
import { EnergyTotalizer } from '../services/energy-totalizer.js';
import { createLogger } from '../shared/logger.js';
import { getPeriodRangeMs, toEpochMs } from '../shared/time.js';
import { normalizeMac } from '../shared/validation.js';
import { DeviceRepository } from '../storage/device-repo.js';
import { EnergyRepository } from '../storage/energy-repo.js';
import { createSqliteDatabase } from '../storage/sqlite.js';

export interface Pan03BackfillPoint {
  sampledAt: number;
  kwh: number;
  sequence: number;
}

/**
 * Extracts strictly monotonic true-kWh checkpoints from Gateway eventLog[] for PAN03 devices
 * affected by the Gateway `meter.kwh` Watt/kWh overwrite bug.
 */
export function extractMonotonicPan03KwhPoints(
  entries: RawPhilioEventLogEntry[],
  options: {
    uid: number;
    fromMs: number;
    maxValidKwh: number;
  }
): Pan03BackfillPoint[] {
  const candidates: Array<{
    sampledAt: number;
    kwh: number;
    sequence: number;
    utcMinute: number;
  }> = [];

  for (const entry of entries) {
    if (entry.uid !== options.uid) continue;
    if (Number(entry.eventCode) !== 4804) continue;
    if (!isCorruptedPhilioMeter(entry.meter)) continue;

    let occurredAt = toEpochMs(entry.timeStamp, 0);
    if (occurredAt <= 0) continue;
    if (
      typeof entry.timeStamp_ms === 'number' &&
      entry.timeStamp_ms >= 0 &&
      entry.timeStamp_ms < 1000
    ) {
      occurredAt += entry.timeStamp_ms;
    }
    if (occurredAt < options.fromMs) continue;

    const rawKwh = entry.meter?.kwh;
    if (typeof rawKwh !== 'number' || !Number.isFinite(rawKwh) || rawKwh < 0) continue;
    const kwh = Number((rawKwh * 0.01).toFixed(4));

    candidates.push({
      sampledAt: occurredAt,
      kwh,
      sequence: typeof entry.sequence === 'number' ? entry.sequence : 0,
      utcMinute: new Date(occurredAt).getUTCMinutes()
    });
  }

  if (candidates.length === 0) return [];

  // Identify the periodic kWh reporting minute (e.g., :12) from points matching current true kWh
  const nearMax = candidates.filter((c) => Math.abs(c.kwh - options.maxValidKwh) <= 0.005);
  const minuteSource =
    nearMax.length > 0
      ? nearMax
      : candidates.filter((c) => c.kwh <= options.maxValidKwh + 0.005);

  const minuteCounts = new Map<number, number>();
  for (const c of minuteSource) {
    minuteCounts.set(c.utcMinute, (minuteCounts.get(c.utcMinute) ?? 0) + 1);
  }

  let modalMinute: number | null = null;
  let bestCount = -1;
  for (const [minute, count] of minuteCounts.entries()) {
    if (count > bestCount) {
      bestCount = count;
      modalMinute = minute;
    }
  }

  const filtered = candidates
    .filter((c) => {
      if (c.kwh > options.maxValidKwh + 0.005) return false;
      if (modalMinute === null) return true;
      const diff = Math.abs(c.utcMinute - modalMinute);
      const wrapDiff = Math.min(diff, 60 - diff);
      return wrapDiff <= 1;
    })
    .sort((a, b) => a.sampledAt - b.sampledAt || a.sequence - b.sequence);

  const result: Pan03BackfillPoint[] = [];
  let maxSeenKwh = -1;

  for (const c of filtered) {
    if (result.length === 0) {
      maxSeenKwh = c.kwh;
      result.push({ sampledAt: c.sampledAt, kwh: c.kwh, sequence: c.sequence });
      continue;
    }
    if (c.kwh + 0.005 < maxSeenKwh) {
      // Drop any stray non-kWh low reading
      continue;
    }
    if (c.kwh > maxSeenKwh + 0.0001) {
      maxSeenKwh = c.kwh;
      result.push({ sampledAt: c.sampledAt, kwh: c.kwh, sequence: c.sequence });
    }
  }

  return result;
}

async function readScaleValue(
  client: PhilioCgiClient,
  uid: number,
  channelId: string,
  scaleVal: 0 | 2,
  delayMs = 250
): Promise<number | null> {
  await client.sdkCommand({ cmd: 'getmeter', uid, val: scaleVal });
  if (delayMs > 0) {
    await new Promise((r) => setTimeout(r, delayMs));
  }
  const devRes = await client.sdkCommand({ cmd: 'getdevice', uid });
  const ch = devRes.device?.[0]?.channel?.find((c) => String(c.chid ?? 0) === channelId);
  const raw = ch?.meter?.kwh;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Number((raw * 0.01).toFixed(scaleVal === 0 ? 4 : 2));
  }
  return null;
}

export async function runRepairCli(argv = process.argv.slice(2)): Promise<void> {
  const dryRun = argv.includes('--dry-run');
  const envPath = resolve(process.cwd(), '.env');
  if (existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
  }

  const coreConfig = loadCoreConfig(process.env);
  const philioConfig = loadPhilioConfig(process.env);
  const logger = createLogger({ level: 'warn', writeToStdout: true });

  const client = new PhilioCgiClient({
    host: philioConfig.gatewayHost,
    port: philioConfig.gatewayPort,
    user: philioConfig.gatewayUser,
    pass: philioConfig.gatewayPass,
    timeoutMs: philioConfig.gatewayTimeoutMs,
    logger
  });

  const ifaceRes = await client.sdkCommand({ cmd: 'getinterface', uid: 0 });
  const ifaceUid = ifaceRes.iface?.[0]?.uid ?? 256;
  const hwObj = Array.isArray(ifaceRes.hw) ? ifaceRes.hw[0] : ifaceRes.hw;
  const gatewayMac = normalizeMac(hwObj?.mac);

  const [devRes, allMeta, evRes] = await Promise.all([
    client.sdkCommand({ cmd: 'getdevice', uid: ifaceUid }),
    client.networkJson('jsongetall').catch(() => null),
    client.networkJson<{ eventLog?: RawPhilioEventLogEntry[] }>('jsongetevent')
  ]);

  const metadata = allMeta ? parseJsonGetAllMetadata(allMeta, philioConfig.homeId) : undefined;
  const rawDevices = Array.isArray(devRes.device) ? devRes.device : [];
  const eventLog = Array.isArray(evRes.eventLog) ? evRes.eventLog : [];

  const now = Date.now();
  const monthRange = getPeriodRangeMs('month', coreConfig.timezone, now);
  const todayRange = getPeriodRangeMs('today', coreConfig.timezone, now);

  const targets = rawDevices.flatMap((rawDev) => {
    const ch = (rawDev.channel ?? []).find((c) => isCorruptedPhilioMeter(c.meter));
    return ch ? [{ rawDev, channelId: String(ch.chid ?? 0) }] : [];
  });

  if (targets.length === 0) {
    console.log('No PAN03/corrupted-meter devices found on gateway. Nothing to repair.');
    return;
  }

  const db = dryRun
    ? null
    : createSqliteDatabase({
        dbPath: coreConfig.dbPath,
        retentionDays: coreConfig.retentionDays,
        logger,
        enableAutoRetentionTimer: false
      });

  try {
    const deviceRepo = db ? new DeviceRepository(db) : null;
    const energyRepo = db ? new EnergyRepository(db) : null;
    const energyTotalizer = db && energyRepo ? new EnergyTotalizer(db, energyRepo) : null;

    if (deviceRepo) {
      deviceRepo.upsertHome({
        homeId: philioConfig.homeId,
        name: coreConfig.defaultHomeName,
        provider: 'philio',
        timezone: coreConfig.timezone,
        createdAt: now
      });
    }

    for (const { rawDev, channelId } of targets) {
      const uid = rawDev.uid;
      const currentTrueKwh = await readScaleValue(client, uid, channelId, 0);
      const currentWatt = await readScaleValue(client, uid, channelId, 2);

      if (currentTrueKwh === null) {
        console.warn(`UID ${uid}: unable to read current true kWh via getmeter(val=0); skipping.`);
        continue;
      }

      const snap = decodeDeviceSnapshot({
        gatewayMac,
        interfaceUid: ifaceUid,
        homeId: philioConfig.homeId,
        rawDevice: rawDev,
        metadata,
        importNames: philioConfig.importGatewayNames,
        nowMs: now
      });

      const points = extractMonotonicPan03KwhPoints(eventLog, {
        uid,
        fromMs: monthRange.fromMs,
        maxValidKwh: currentTrueKwh
      });

      const fmtTs = (ms: number) =>
        new Date(ms).toLocaleString('zh-TW', { timeZone: coreConfig.timezone, hour12: false });

      if (dryRun) {
        const baselineKwh = points[0]?.kwh ?? currentTrueKwh;
        const monthKwh = Number((currentTrueKwh - baselineKwh).toFixed(4));
        const preToday = [...points].reverse().find((p) => p.sampledAt < todayRange.fromMs);
        const todayBase = preToday?.kwh ?? baselineKwh;
        const todayKwh = Number(Math.max(0, currentTrueKwh - todayBase).toFixed(4));

        console.log(
          JSON.stringify(
            {
              dryRun: true,
              deviceId: snap.deviceId,
              channelId,
              monthRange: { from: fmtTs(monthRange.fromMs), to: fmtTs(monthRange.toMs) },
              currentTrueKwh,
              currentWatt,
              plannedMonthKwh: monthKwh,
              plannedTodayKwh: todayKwh,
              checkpoints: points.map((p) => ({
                time: fmtTs(p.sampledAt),
                kwh: p.kwh,
                sequence: p.sequence
              }))
            },
            null,
            2
          )
        );
        continue;
      }

      if (!db || !deviceRepo || !energyRepo || !energyTotalizer) continue;

      const targetCh = snap.channels.find((c) => c.channelId === channelId);
      if (targetCh && currentWatt !== null) {
        targetCh.numericValue = currentWatt;
        targetCh.unit = 'W';
      }
      deviceRepo.upsertDeviceSnapshot(snap);

      db.transaction(() => {
        db.raw.prepare('DELETE FROM energy_samples WHERE device_id = ?').run(snap.deviceId);
        db.raw.prepare('DELETE FROM energy_counters WHERE device_id = ?').run(snap.deviceId);
        db.raw
          .prepare("DELETE FROM events WHERE device_id = ? AND event_code = 'meter_reset'")
          .run(snap.deviceId);
      });

      for (const pt of points) {
        energyTotalizer.record({
          deviceId: snap.deviceId,
          channelId,
          meter: { kwh: pt.kwh },
          sampledAt: pt.sampledAt
        });
      }

      const lastRecordedTs = points.at(-1)?.sampledAt ?? 0;
      const finalSampleTs = Math.max(now, lastRecordedTs + 1);
      energyTotalizer.record({
        deviceId: snap.deviceId,
        channelId,
        meter: {
          ...(currentWatt !== null ? { watt: currentWatt } : {}),
          kwh: currentTrueKwh
        },
        sampledAt: finalSampleTs
      });

      if (currentWatt !== null) {
        db.raw
          .prepare(
            "UPDATE device_channels SET numeric_value = ?, unit = 'W', last_report_at = ? WHERE device_id = ? AND channel_id = ?"
          )
          .run(currentWatt, finalSampleTs, snap.deviceId, channelId);
      }

      const monthSummary = energyRepo.getSummaryByRange({
        fromMs: monthRange.fromMs,
        toMs: finalSampleTs,
        deviceId: snap.deviceId
      })[0];
      const todaySummary = energyRepo.getSummaryByRange({
        fromMs: todayRange.fromMs,
        toMs: finalSampleTs,
        deviceId: snap.deviceId
      })[0];

      console.log(
        JSON.stringify(
          {
            repaired: true,
            deviceId: snap.deviceId,
            channelId,
            checkpointsReplayed: points.length,
            monthRange: { from: fmtTs(monthRange.fromMs), to: fmtTs(finalSampleTs) },
            monthKwh: monthSummary?.periodKwh ?? 0,
            todayKwh: todaySummary?.periodKwh ?? 0,
            lifetimeKwh: monthSummary?.lifetimeKwh ?? currentTrueKwh,
            latestWatt: monthSummary?.latestWatt ?? currentWatt,
            resetCount: monthSummary?.resetCount ?? 0
          },
          null,
          2
        )
      );
    }
  } finally {
    db?.close();
  }
}

const isEntry =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  runRepairCli().catch((err) => {
    console.error('PAN03 repair failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
