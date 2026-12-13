import { describe, expect, it } from 'vitest';
import type {
  AuthPrincipal,
  CommandResult,
  DeviceCommand,
  NormalizedDeviceSnapshot,
  ProviderHealthStatus
} from '../src/domain/models.js';
import { ProviderRegistry, type IoTProvider } from '../src/domain/provider.js';
import { loadCoreConfig } from '../src/config/config.js';
import { CommandService } from '../src/services/command-service.js';
import { EnergyTotalizer } from '../src/services/energy-totalizer.js';
import { IngestionService } from '../src/services/ingestion-service.js';
import { QueryService } from '../src/services/query-service.js';
import { createLogger } from '../src/shared/logger.js';
import { AuditRepository } from '../src/storage/audit-repo.js';
import { DeviceRepository } from '../src/storage/device-repo.js';
import { EnergyRepository } from '../src/storage/energy-repo.js';
import { EventRepository } from '../src/storage/event-repo.js';
import { createSqliteDatabase } from '../src/storage/sqlite.js';

describe('Ingestion, Alias Preservation, Battery Guard & Alerts', () => {
  it('deduplicates events, preserves user alias/room on resync, guards battery refresh, and aggregates alerts', async () => {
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

    const executedCommands: DeviceCommand[] = [];
    const mockProvider: IoTProvider = {
      id: 'philio',
      homeId: 'home-main',
      async start() {},
      async dispose() {},
      async syncDevices() {
        return [];
      },
      async executeCommand(cmd: DeviceCommand): Promise<CommandResult> {
        executedCommands.push(cmd);
        if (cmd.kind === 'set_config' && cmd.device.powerSource === 'battery') {
          return { status: 'queued', respCode: 100, message: 'Queued for wakeup' };
        }
        return { status: 'ok', respCode: 100, message: 'OK' };
      },
      getHealth(): ProviderHealthStatus {
        return {
          provider: 'philio',
          homeId: 'home-main',
          status: 'healthy',
          lastSyncAt: Date.now(),
          lastError: null,
          details: {}
        };
      }
    };

    const registry = new ProviderRegistry();
    registry.register(mockProvider);

    const commandService = new CommandService({
      deviceRepo,
      auditRepo,
      providerRegistry: registry,
      ingestionService: ingestion,
      logger
    });

    const config = loadCoreConfig({});
    const queryService = new QueryService({
      deviceRepo,
      eventRepo,
      energyRepo,
      auditRepo,
      providerRegistry: registry,
      config
    });

    const now = Date.now();
    deviceRepo.upsertHome({
      homeId: 'home-main',
      name: 'Main Home',
      provider: 'philio',
      timezone: 'Asia/Taipei',
      createdAt: now
    });

    const batterySnap: NormalizedDeviceSnapshot = {
      deviceId: 'philio:AABBCCDDEEFF:270',
      homeId: 'home-main',
      provider: 'philio',
      externalId: 'AABBCCDDEEFF:270',
      productCode: '0101020C',
      modelName: 'Philio PST02-A 4 in 1 Multi-Sensor',
      suggestedAlias: 'Gateway Name',
      suggestedRoom: 'Gateway Room',
      powerSource: 'battery',
      batteryLevel: 12,
      lowBattery: true,
      onlineStatus: 'online',
      lastSeenAt: now - 48 * 3_600_000, // stale 48h
      rawMetaJson: JSON.stringify({ rssi: 18, packetWait: 2 }),
      channels: [
        {
          channelId: '0',
          funcType: 13,
          ctrlType: 0,
          capability: 'contact',
          stateText: 'closed',
          numericValue: 0,
          unit: null,
          basicValue: 0,
          rawChannelJson: '{}',
          lastReportAt: now - 48 * 3_600_000
        }
      ]
    };

    ingestion.ingestSnapshot(batterySnap);

    // Second device that has not reported for 48h -> triggers stale_device alert
    ingestion.ingestSnapshot({
      ...batterySnap,
      deviceId: 'philio:AABBCCDDEEFF:271',
      externalId: 'AABBCCDDEEFF:271',
      suggestedAlias: '走廊感測器',
      suggestedRoom: '走廊',
      lowBattery: false,
      batteryLevel: 85,
      rawMetaJson: '{}'
    });

    // User renames alias & room locally
    deviceRepo.updateDeviceMeta(batterySnap.deviceId, { alias: '大門感測器', room: '玄關' });

    // Resync from gateway with different suggested names -> must NOT overwrite local alias/room
    ingestion.ingestSnapshot({
      ...batterySnap,
      suggestedAlias: 'Door Sensor Default',
      suggestedRoom: 'Corridor'
    });

    const stored = deviceRepo.getDeviceById(batterySnap.deviceId);
    expect(stored?.alias).toBe('大門感測器');
    expect(stored?.room).toBe('玄關');

    // Event deduplication
    const ev = {
      eventUid: 'philio:AABBCCDDEEFF:270:0:99:1700000000:4001',
      deviceId: batterySnap.deviceId,
      homeId: 'home-main',
      provider: 'philio',
      externalId: 'AABBCCDDEEFF:270',
      channelId: '0',
      eventCode: '4001',
      capability: 'tamper' as const,
      summary: 'Tamper trigger',
      numericValue: 1,
      unit: null,
      rawJson: '{}',
      occurredAt: now - 1000,
      receivedAt: now
    };
    expect(ingestion.ingestEvent(ev).deduplicated).toBe(false);
    expect(ingestion.ingestEvent(ev).deduplicated).toBe(true);

    const principal: AuthPrincipal = {
      actorType: 'mcp',
      actorName: 'admin_agent',
      role: 'admin',
      tokenId: 'tok_admin'
    };

    // Battery refresh_state must be rejected without calling provider
    const refreshRes = await commandService.refreshDeviceState({
      deviceQuery: '大門感測器',
      principal
    });
    expect(refreshRes.result.status).toBe('rejected');
    expect(executedCommands).toHaveLength(0);

    // Battery set_config must return queued
    const cfgRes = await commandService.setDeviceConfig({
      deviceQuery: '大門感測器',
      paramKey: '7',
      value: 20,
      size: 1,
      principal
    });
    expect(cfgRes.result.status).toBe('queued');
    expect(executedCommands).toHaveLength(1);

    const audits = auditRepo.queryAuditLogs();
    expect(audits).toHaveLength(2);
    expect(audits[0]!.actorName).toBe('admin_agent');

    // Alerts aggregation (low_battery, stale_device, weak_rssi, packet_wait, tamper)
    const alerts = queryService.getAlerts({ staleHours: 24 });
    const types = new Set(alerts.map((a) => a.type));
    expect(types.has('low_battery')).toBe(true);
    expect(types.has('stale_device')).toBe(true);
    expect(types.has('weak_rssi')).toBe(true);
    expect(types.has('packet_wait')).toBe(true);
    expect(types.has('tamper')).toBe(true);

    // Verify 4804 meter_report on channel 0 preserves switch capability and stateText ('off')
    const switchDeviceId = 'philio:AABBCCDDEEFF:264';
    ingestion.ingestSnapshot({
      deviceId: switchDeviceId,
      homeId: 'home-main',
      provider: 'philio',
      externalId: 'AABBCCDDEEFF:264',
      productCode: '0101010F',
      modelName: 'Philio PAN03',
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
          numericValue: 12,
          unit: 'W',
          basicValue: 255,
          rawChannelJson: '{}',
          lastReportAt: now
        }
      ]
    });

    ingestion.ingestEvent({
      eventUid: 'ev-5102-off',
      deviceId: switchDeviceId,
      homeId: 'home-main',
      provider: 'philio',
      externalId: 'AABBCCDDEEFF:264',
      channelId: '0',
      eventCode: '5102',
      capability: 'switch',
      summary: 'Status update: off',
      numericValue: 0,
      unit: null,
      basicValue: 0,
      stateText: 'off',
      rawJson: '{}',
      occurredAt: now + 100,
      receivedAt: now + 100
    });

    ingestion.ingestEvent({
      eventUid: 'ev-4804-meter',
      deviceId: switchDeviceId,
      homeId: 'home-main',
      provider: 'philio',
      externalId: 'AABBCCDDEEFF:264',
      channelId: '0',
      eventCode: '4804',
      capability: 'power_meter',
      summary: 'Meter report: 0.1 W',
      numericValue: 0.1,
      unit: 'W',
      basicValue: 0,
      stateText: '0.1 W',
      meter: { watt: 0.1, kwh: 0.3 },
      rawJson: '{}',
      occurredAt: now + 200,
      receivedAt: now + 200
    });

    const afterMeter = deviceRepo.getDeviceById(switchDeviceId);
    expect(afterMeter?.channels[0]?.capability).toBe('switch');
    expect(afterMeter?.channels[0]?.stateText).toBe('off');
    expect(afterMeter?.channels[0]?.numericValue).toBe(0.1);
    expect(afterMeter?.channels[0]?.unit).toBe('W');

    db.close();
  });
});
