import { describe, expect, it } from 'vitest';
import { EnergyTotalizer } from '../src/services/energy-totalizer.js';
import { IngestionService } from '../src/services/ingestion-service.js';
import { createLogger } from '../src/shared/logger.js';
import { AuditRepository } from '../src/storage/audit-repo.js';
import { DeviceRepository } from '../src/storage/device-repo.js';
import { EnergyRepository } from '../src/storage/energy-repo.js';
import { EventRepository } from '../src/storage/event-repo.js';
import { createSqliteDatabase } from '../src/storage/sqlite.js';

function setupDb() {
  const logger = createLogger({ level: 'error', writeToStdout: false });
  const db = createSqliteDatabase({
    dbPath: ':memory:',
    retentionDays: 30,
    logger,
    enableAutoRetentionTimer: false
  });
  const deviceRepo = new DeviceRepository(db);
  const eventRepo = new EventRepository(db);
  const energyRepo = new EnergyRepository(db);
  const auditRepo = new AuditRepository(db);
  const energyTotalizer = new EnergyTotalizer(db, energyRepo);
  const ingestion = new IngestionService({
    deviceRepo,
    eventRepo,
    energyTotalizer,
    logger
  });

  const now = Date.now();
  deviceRepo.upsertHome({
    homeId: 'home-main',
    name: 'Main',
    provider: 'philio',
    timezone: 'Asia/Taipei',
    createdAt: now
  });

  ingestion.ingestSnapshot({
    deviceId: 'philio:001122334455:260',
    homeId: 'home-main',
    provider: 'philio',
    externalId: '001122334455:260',
    productCode: '01010128',
    modelName: 'Philio PAN15',
    powerSource: 'ac',
    batteryLevel: null,
    lowBattery: false,
    onlineStatus: 'online',
    lastSeenAt: now,
    rawMetaJson: '{}',
    channels: [
      {
        channelId: '0',
        funcType: 22,
        ctrlType: 23,
        capability: 'switch',
        stateText: 'on',
        numericValue: 50,
        unit: 'W',
        basicValue: 255,
        rawChannelJson: '{}',
        lastReportAt: now
      }
    ]
  });

  return { db, deviceRepo, eventRepo, energyRepo, auditRepo, energyTotalizer, ingestion };
}

describe('EnergyTotalizer & Retention Policy', () => {
  it('compensates power-loss counter resets and sums interval delta_kwh accurately', () => {
    const { db, energyRepo, energyTotalizer, ingestion, eventRepo } = setupDb();
    const deviceId = 'philio:001122334455:260';
    const baseTime = Date.now() - 10_000;

    // 1. Baseline reading (old accumulated 10.00 kWh on plug -> delta must be 0)
    const r1 = energyTotalizer.record({
      deviceId,
      channelId: '0',
      meter: { watt: 100, kwh: 10.0 },
      sampledAt: baseTime + 1000
    });
    expect(r1.sample.deltaKwh).toBe(0);
    expect(r1.counter?.lifetimeKwh).toBe(10.0);
    expect(r1.resetDetected).toBe(false);

    // 2. Normal increase: 10.00 -> 12.50 (delta = 2.50)
    const r2 = energyTotalizer.record({
      deviceId,
      channelId: '0',
      meter: { watt: 150, kwh: 12.5 },
      sampledAt: baseTime + 2000
    });
    expect(r2.sample.deltaKwh).toBe(2.5);
    expect(r2.counter?.lifetimeKwh).toBe(12.5);

    // 3. Minor jitter within EPSILON (12.497 vs 12.50 -> diff 0.003 < 0.005): no reset!
    const r3 = energyTotalizer.record({
      deviceId,
      channelId: '0',
      meter: { watt: 140, kwh: 12.497 },
      sampledAt: baseTime + 3000
    });
    expect(r3.resetDetected).toBe(false);
    expect(r3.sample.deltaKwh).toBe(0);
    expect(r3.counter?.resetCount).toBe(0);

    // 4. Unplug / power-loss reset via ingestion event: raw resets to 0.35 kWh
    ingestion.ingestEvent({
      eventUid: 'ev-reset-1',
      deviceId,
      homeId: 'home-main',
      provider: 'philio',
      externalId: '001122334455:260',
      channelId: '0',
      eventCode: '4804',
      capability: 'power_meter',
      summary: 'Meter report',
      numericValue: 120,
      unit: 'W',
      meter: { watt: 120, kwh: 0.35 },
      rawJson: '{}',
      occurredAt: baseTime + 4000,
      receivedAt: baseTime + 4000
    });

    const counterAfterReset = energyRepo.getCounter(deviceId, '0');
    expect(counterAfterReset?.resetCount).toBe(1);
    expect(counterAfterReset?.offsetKwh).toBe(12.5);
    expect(counterAfterReset?.lastRawKwh).toBe(0.35);
    expect(counterAfterReset?.lifetimeKwh).toBe(12.85);

    // 5. Subsequent normal increment after reset: 0.35 -> 0.85 (delta = 0.50)
    energyTotalizer.record({
      deviceId,
      channelId: '0',
      meter: { watt: 180, kwh: 0.85 },
      sampledAt: baseTime + 5000
    });

    const summary = energyRepo.getSummaryByRange({
      fromMs: baseTime,
      toMs: baseTime + 10_000,
      deviceId
    });
    expect(summary).toHaveLength(1);
    // 0 + 2.50 + 0 + 0.35 + 0.50 = 3.35 kWh
    expect(summary[0]!.periodKwh).toBe(3.35);
    expect(summary[0]!.lifetimeKwh).toBe(13.35);
    expect(summary[0]!.resetCount).toBe(1);

    const resetEvents = eventRepo.queryEvents({ eventCode: 'meter_reset' });
    expect(resetEvents).toHaveLength(1);
    expect(resetEvents[0]!.summary).toContain('12.5 kWh -> 0.35 kWh');

    db.close();
  });

  it('purges >30d events/samples/audits while preserving devices and energy_counters permanently', () => {
    const { db, deviceRepo, energyRepo, energyTotalizer, eventRepo, auditRepo } = setupDb();
    const deviceId = 'philio:001122334455:260';
    const now = Date.now();
    const oldTs = now - 35 * 86_400_000;

    energyTotalizer.record({
      deviceId,
      channelId: '0',
      meter: { watt: 100, kwh: 5.0 },
      sampledAt: oldTs
    });

    eventRepo.insertEvent({
      eventUid: 'old-event',
      deviceId,
      homeId: 'home-main',
      provider: 'philio',
      externalId: '001122334455:260',
      channelId: '0',
      eventCode: '4101',
      capability: 'motion',
      summary: 'Old motion',
      numericValue: 1,
      unit: null,
      rawJson: '{}',
      occurredAt: oldTs,
      receivedAt: oldTs
    });

    auditRepo.insertAuditLog({
      actorType: 'mcp',
      actorName: 'gemini_agent',
      deviceId,
      command: 'switch',
      payloadJson: '{}',
      resultStatus: 'ok',
      respCode: 100,
      errorMessage: null,
      createdAt: oldTs
    });

    const cleaned = db.runRetentionCleanup(now);
    expect(cleaned.eventsDeleted).toBe(1);
    expect(cleaned.energySamplesDeleted).toBe(1);
    expect(cleaned.auditLogsDeleted).toBe(1);

    // Master device and energy_counters MUST still exist!
    expect(deviceRepo.getDeviceById(deviceId)).not.toBeNull();
    expect(energyRepo.getCounter(deviceId, '0')?.lifetimeKwh).toBe(5.0);

    db.close();
  });

  it('ignores noisy low-load dips (0.3 -> 0, 0.5 -> 0.3) and mid-range partial drops without inflating totals', () => {
    const { db, energyRepo, energyTotalizer, eventRepo } = setupDb();
    const deviceId = 'philio:001122334455:260';
    const baseTime = Date.now() - 20_000;

    // 1. Baseline 0.0 -> 0.30 -> drop to 0.00 (prev < 1.0 kWh -> NOT a genuine reset)
    energyTotalizer.record({
      deviceId,
      channelId: '0',
      meter: { watt: 0.1, kwh: 0.3 },
      sampledAt: baseTime + 1000
    });
    const dip1 = energyTotalizer.record({
      deviceId,
      channelId: '0',
      meter: { watt: 0.1, kwh: 0.0 },
      sampledAt: baseTime + 2000
    });
    expect(dip1.resetDetected).toBe(false);
    expect(dip1.sample.deltaKwh).toBe(0);
    expect(dip1.counter?.resetCount).toBe(0);
    expect(dip1.counter?.lifetimeKwh).toBe(0.3);

    // 2. Jump to 0.50 -> drop to 0.30 (prev < 1.0 kWh and 0.30 > 0.05 -> NOT a genuine reset)
    energyTotalizer.record({
      deviceId,
      channelId: '0',
      meter: { watt: 0.1, kwh: 0.5 },
      sampledAt: baseTime + 3000
    });
    const dip2 = energyTotalizer.record({
      deviceId,
      channelId: '0',
      meter: { watt: 0.1, kwh: 0.3 },
      sampledAt: baseTime + 4000
    });
    expect(dip2.resetDetected).toBe(false);
    expect(dip2.sample.deltaKwh).toBe(0);
    expect(dip2.counter?.resetCount).toBe(0);
    expect(dip2.counter?.lastRawKwh).toBe(0.5);
    expect(dip2.counter?.lifetimeKwh).toBe(0.5);

    // 3. Accumulate to 10.00 -> partial drop to 6.00 (6.00 > 10% of 10.00 -> NOT a genuine reset)
    energyTotalizer.record({
      deviceId,
      channelId: '0',
      meter: { watt: 500, kwh: 10.0 },
      sampledAt: baseTime + 5000
    });
    const partialDrop = energyTotalizer.record({
      deviceId,
      channelId: '0',
      meter: { watt: 500, kwh: 6.0 },
      sampledAt: baseTime + 6000
    });
    expect(partialDrop.resetDetected).toBe(false);
    expect(partialDrop.sample.deltaKwh).toBe(0);
    expect(partialDrop.counter?.resetCount).toBe(0);
    expect(partialDrop.counter?.lastRawKwh).toBe(10.0);
    expect(partialDrop.counter?.lifetimeKwh).toBe(10.0);

    expect(eventRepo.queryEvents({ eventCode: 'meter_reset' })).toHaveLength(0);
    const summary = energyRepo.getSummaryByRange({
      fromMs: baseTime,
      toMs: baseTime + 10_000,
      deviceId
    });
    // Only monotonic increases: 0 + 0.2 + 9.5 = 9.7 kWh
    expect(summary[0]!.periodKwh).toBe(9.7);

    db.close();
  });

  it('skips out-of-order historical samples without false resets and does not cap legitimate high-power appliances', () => {
    const { db, energyRepo, energyTotalizer, eventRepo } = setupDb();
    const deviceId = 'philio:001122334455:260';
    const baseTime = Date.now() - 3_600_000;

    // 1. Record current baseline at baseTime + 60s
    const baseline = energyTotalizer.record({
      deviceId,
      channelId: '0',
      meter: { watt: 50, kwh: 20.0 },
      sampledAt: baseTime + 60_000
    });
    expect(baseline.skipped).toBeUndefined();
    expect(baseline.counter?.lifetimeKwh).toBe(20.0);

    // 2. Out-of-order historical replay (>5s older than counter updatedAt) must be skipped
    const stale = energyTotalizer.record({
      deviceId,
      channelId: '0',
      meter: { watt: 1, kwh: 0.4 },
      sampledAt: baseTime
    });
    expect(stale.skipped).toBe(true);
    expect(stale.resetDetected).toBe(false);
    expect(stale.sample.deltaKwh).toBe(0);
    expect(energyRepo.getCounter(deviceId, '0')?.resetCount).toBe(0);
    expect(energyRepo.getCounter(deviceId, '0')?.lifetimeKwh).toBe(20.0);

    // 3. Legitimate high-power appliance (e.g. 2000W heater running 1 hour -> +2.0 kWh)
    const heater = energyTotalizer.record({
      deviceId,
      channelId: '0',
      meter: { watt: 2000, kwh: 22.0 },
      sampledAt: baseTime + 3_660_000
    });
    expect(heater.skipped).toBeUndefined();
    expect(heater.sample.deltaKwh).toBe(2.0);
    expect(heater.counter?.lifetimeKwh).toBe(22.0);

    expect(eventRepo.queryEvents({ eventCode: 'meter_reset' })).toHaveLength(0);
    const summary = energyRepo.getSummaryByRange({
      fromMs: baseTime - 10_000,
      toMs: baseTime + 4_000_000,
      deviceId
    });
    expect(summary[0]!.periodKwh).toBe(2.0);
    expect(summary[0]!.latestWatt).toBe(2000);

    db.close();
  });

  it('computes aggregated all-devices power timeline seeded from pre-window state', () => {
    const { db, energyRepo, energyTotalizer, ingestion } = setupDb();
    const devA = 'philio:001122334455:260';
    const devB = 'philio:001122334455:264';
    const baseTime = Date.now() - 100_000;

    ingestion.ingestSnapshot({
      deviceId: devB,
      homeId: 'home-main',
      provider: 'philio',
      externalId: '001122334455:264',
      productCode: '0101010F',
      modelName: 'Philio PAN03',
      powerSource: 'ac',
      batteryLevel: null,
      lowBattery: false,
      onlineStatus: 'online',
      lastSeenAt: baseTime,
      rawMetaJson: '{}',
      channels: []
    });

    // Seed devA before window at 40 W
    energyTotalizer.record({
      deviceId: devA,
      channelId: '0',
      meter: { watt: 40, kwh: 1.0 },
      sampledAt: baseTime
    });

    const fromMs = baseTime + 10_000;
    const toMs = baseTime + 90_000;

    // Inside window: devB turns on at 100 W -> total 140 W
    energyTotalizer.record({
      deviceId: devB,
      channelId: '0',
      meter: { watt: 100, kwh: 5.0 },
      sampledAt: baseTime + 30_000
    });

    // Inside window: devA drops to 10 W -> total 110 W
    energyTotalizer.record({
      deviceId: devA,
      channelId: '0',
      meter: { watt: 10, kwh: 1.05 },
      sampledAt: baseTime + 60_000
    });

    const series = energyRepo.getAggregatedSeries({ fromMs, toMs });
    expect(series.map((p) => ({ watt: p.watt, deviceId: p.deviceId }))).toEqual([
      { watt: 40, deviceId: '__all__' },
      { watt: 140, deviceId: '__all__' },
      { watt: 110, deviceId: '__all__' }
    ]);
    expect(series[0]!.sampledAt).toBe(fromMs);

    db.close();
  });
});
