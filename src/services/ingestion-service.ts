import type {
  NormalizedDeviceSnapshot,
  NormalizedEvent,
  NormalizedMeterData
} from '../domain/models.js';
import type { ProviderEventSink } from '../domain/provider.js';
import type { Logger } from '../shared/logger.js';
import type { DeviceRepository } from '../storage/device-repo.js';
import type { EventRepository } from '../storage/event-repo.js';
import type { EnergyTotalizer } from './energy-totalizer.js';

export type BroadcastFn = (eventName: string, payload: unknown) => void;

export interface IngestionServiceDeps {
  deviceRepo: DeviceRepository;
  eventRepo: EventRepository;
  energyTotalizer: EnergyTotalizer;
  onBroadcast?: BroadcastFn;
  logger: Logger;
}

export class IngestionService implements ProviderEventSink {
  private readonly deviceRepo: DeviceRepository;
  private readonly eventRepo: EventRepository;
  private readonly energyTotalizer: EnergyTotalizer;
  private readonly onBroadcast?: BroadcastFn;
  private readonly logger: Logger;

  constructor(deps: IngestionServiceDeps) {
    this.deviceRepo = deps.deviceRepo;
    this.eventRepo = deps.eventRepo;
    this.energyTotalizer = deps.energyTotalizer;
    this.onBroadcast = deps.onBroadcast;
    this.logger = deps.logger;
  }

  ingestSnapshot(snapshot: NormalizedDeviceSnapshot): void {
    this.deviceRepo.upsertDeviceSnapshot(snapshot);

    for (const ch of snapshot.channels) {
      if (ch.meter && hasMeterData(ch.meter)) {
        const res = this.energyTotalizer.record({
          deviceId: snapshot.deviceId,
          channelId: ch.channelId,
          meter: ch.meter,
          sampledAt: ch.lastReportAt || snapshot.lastSeenAt
        });
        if (res.resetDetected) {
          this.recordMeterResetEvent({
            deviceId: snapshot.deviceId,
            homeId: snapshot.homeId,
            provider: snapshot.provider,
            externalId: snapshot.externalId,
            channelId: ch.channelId,
            previousRawKwh: res.previousRawKwh ?? 0,
            newRawKwh: res.sample.rawKwh ?? 0,
            lifetimeKwh: res.counter?.lifetimeKwh ?? 0,
            occurredAt: res.sample.sampledAt
          });
        }
      }
    }

    const updated = this.deviceRepo.getDeviceById(snapshot.deviceId);
    if (updated) {
      this.onBroadcast?.('device_update', { device: updated });
    }
  }

  ingestEvent(event: NormalizedEvent): { deduplicated: boolean } {
    const inserted = this.eventRepo.insertEvent(event);
    if (!inserted) {
      this.logger.debug('Deduplicated duplicate event', { eventUid: event.eventUid });
      return { deduplicated: true };
    }

    if (!event.skipDeviceUpsert) {
      this.deviceRepo.updateDeviceFromEvent(
        event.deviceId,
        event.homeId,
        event.provider,
        event.externalId,
        {
          lastSeenAt: event.occurredAt,
          onlineStatus: 'online',
          powerSource: event.powerSource,
          batteryLevel: event.batteryLevel,
          lowBattery: event.lowBattery,
          channel: {
            channelId: event.channelId,
            capability: event.capability,
            stateText: event.stateText ?? event.summary,
            numericValue: event.numericValue,
            unit: event.unit,
            basicValue: event.basicValue ?? null,
            rawChannelJson: event.rawJson,
            lastReportAt: event.occurredAt
          }
        }
      );
    }

    if (event.meter && hasMeterData(event.meter)) {
      const res = this.energyTotalizer.record({
        deviceId: event.deviceId,
        channelId: event.channelId,
        meter: event.meter,
        sampledAt: event.occurredAt
      });

      if (res.resetDetected) {
        this.recordMeterResetEvent({
          deviceId: event.deviceId,
          homeId: event.homeId,
          provider: event.provider,
          externalId: event.externalId,
          channelId: event.channelId,
          previousRawKwh: res.previousRawKwh ?? 0,
          newRawKwh: res.sample.rawKwh ?? 0,
          lifetimeKwh: res.counter?.lifetimeKwh ?? 0,
          occurredAt: event.occurredAt
        });
      }
    }

    this.onBroadcast?.('event', { event });
    if (!event.skipDeviceUpsert) {
      const updated = this.deviceRepo.getDeviceById(event.deviceId);
      if (updated) {
        this.onBroadcast?.('device_update', { device: updated });
      }
    }

    return { deduplicated: false };
  }

  private recordMeterResetEvent(params: {
    deviceId: string;
    homeId: string;
    provider: string;
    externalId: string;
    channelId: string;
    previousRawKwh: number;
    newRawKwh: number;
    lifetimeKwh: number;
    occurredAt: number;
  }): void {
    const resetEvent: NormalizedEvent = {
      eventUid: `meter_reset:${params.deviceId}:${params.channelId}:${params.occurredAt}:${params.newRawKwh}`,
      deviceId: params.deviceId,
      homeId: params.homeId,
      provider: params.provider,
      externalId: params.externalId,
      channelId: params.channelId,
      eventCode: 'meter_reset',
      capability: 'energy_meter',
      summary: `Meter counter reset compensated: ${params.previousRawKwh} kWh -> ${params.newRawKwh} kWh (lifetime ${params.lifetimeKwh} kWh)`,
      numericValue: params.lifetimeKwh,
      unit: 'kWh',
      rawJson: JSON.stringify({
        type: 'meter_reset',
        previousRawKwh: params.previousRawKwh,
        newRawKwh: params.newRawKwh,
        lifetimeKwh: params.lifetimeKwh
      }),
      occurredAt: params.occurredAt,
      receivedAt: Date.now()
    };

    const inserted = this.eventRepo.insertEvent(resetEvent);
    if (inserted) {
      this.logger.warn('Energy meter reset detected and compensated', {
        deviceId: params.deviceId,
        channelId: params.channelId,
        previousRawKwh: params.previousRawKwh,
        newRawKwh: params.newRawKwh,
        lifetimeKwh: params.lifetimeKwh
      });
      this.onBroadcast?.('event', { event: resetEvent });
    }
  }
}

function hasMeterData(meter: NormalizedMeterData): boolean {
  return (
    meter.watt !== undefined ||
    meter.voltage !== undefined ||
    meter.currentMa !== undefined ||
    meter.pf !== undefined ||
    meter.kwh !== undefined
  );
}
