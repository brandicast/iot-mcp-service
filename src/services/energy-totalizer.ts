import type {
  EnergyCounterRecord,
  EnergySampleRecord,
  NormalizedMeterData
} from '../domain/models.js';
import type { EnergyRepository } from '../storage/energy-repo.js';
import type { SqliteDatabase } from '../storage/sqlite.js';

export const ENERGY_RESET_EPSILON_KWH = 0.005;
export const ENERGY_RESET_MIN_PREV_KWH = 1.0;
export const ENERGY_RESET_MAX_NEW_RATIO = 0.1;
export const ENERGY_RESET_MIN_NEW_FLOOR_KWH = 0.05;
export const STALE_SAMPLE_TOLERANCE_MS = 5_000;

export interface EnergyRecordResult {
  sample: EnergySampleRecord;
  counter: EnergyCounterRecord | null;
  resetDetected: boolean;
  previousRawKwh?: number;
  skipped?: boolean;
}

/**
 * Monotonic Counter Reset Compensation for Smart Plugs (SPEC 6.3).
 * Atomically updates energy_counters and appends energy_samples within one SQLite transaction.
 */
export class EnergyTotalizer {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly energyRepo: EnergyRepository
  ) {}

  record(params: {
    deviceId: string;
    channelId: string;
    meter: NormalizedMeterData;
    sampledAt: number;
  }): EnergyRecordResult {
    const { deviceId, channelId, meter, sampledAt } = params;

    return this.db.transaction(() => {
      const existing = this.energyRepo.getCounter(deviceId, channelId);

      if (existing && sampledAt < existing.updatedAt - STALE_SAMPLE_TOLERANCE_MS) {
        const rawKwh =
          meter.kwh !== undefined && Number.isFinite(meter.kwh)
            ? Number(meter.kwh.toFixed(4))
            : null;
        return {
          sample: {
            deviceId,
            channelId,
            watt: meter.watt ?? null,
            voltage: meter.voltage ?? null,
            currentMa: meter.currentMa ?? null,
            pf: meter.pf ?? null,
            rawKwh,
            deltaKwh: 0,
            lifetimeKwh: existing.lifetimeKwh,
            isResetDetected: false,
            sampledAt
          },
          counter: existing,
          resetDetected: false,
          skipped: true
        };
      }

      if (meter.kwh === undefined || !Number.isFinite(meter.kwh)) {
        const sample: EnergySampleRecord = {
          deviceId,
          channelId,
          watt: meter.watt ?? null,
          voltage: meter.voltage ?? null,
          currentMa: meter.currentMa ?? null,
          pf: meter.pf ?? null,
          rawKwh: null,
          deltaKwh: 0,
          lifetimeKwh: existing?.lifetimeKwh ?? null,
          isResetDetected: false,
          sampledAt
        };
        const id = this.energyRepo.insertSample(sample);
        return {
          sample: { ...sample, id },
          counter: existing,
          resetDetected: false
        };
      }

      const newRaw = Number(meter.kwh.toFixed(4));
      let nextCounter: EnergyCounterRecord;
      let deltaKwh = 0;
      let resetDetected = false;
      let previousRawKwh: number | undefined;

      if (!existing) {
        // First baseline observation: do not count historical hardware accumulation as new delta
        nextCounter = {
          deviceId,
          channelId,
          lastRawKwh: newRaw,
          offsetKwh: 0,
          lifetimeKwh: newRaw,
          resetCount: 0,
          lastResetAt: null,
          updatedAt: sampledAt
        };
      } else if (newRaw >= existing.lastRawKwh - ENERGY_RESET_EPSILON_KWH) {
        deltaKwh = Number(Math.max(0, newRaw - existing.lastRawKwh).toFixed(4));
        const effectiveRaw = Math.max(newRaw, existing.lastRawKwh);
        nextCounter = {
          deviceId,
          channelId,
          lastRawKwh: effectiveRaw,
          offsetKwh: existing.offsetKwh,
          lifetimeKwh: Number((existing.offsetKwh + effectiveRaw).toFixed(4)),
          resetCount: existing.resetCount,
          lastResetAt: existing.lastResetAt,
          updatedAt: sampledAt
        };
      } else {
        const resetUpperBound = Math.max(
          ENERGY_RESET_MIN_NEW_FLOOR_KWH,
          existing.lastRawKwh * ENERGY_RESET_MAX_NEW_RATIO
        );
        const isGenuineReset =
          existing.lastRawKwh >= ENERGY_RESET_MIN_PREV_KWH && newRaw <= resetUpperBound;

        if (isGenuineReset) {
          // Genuine hardware counter reset detected (e.g. smart plug unplugged & re-plugged)
          resetDetected = true;
          previousRawKwh = existing.lastRawKwh;
          const nextOffset = Number((existing.offsetKwh + existing.lastRawKwh).toFixed(4));
          deltaKwh = newRaw;
          nextCounter = {
            deviceId,
            channelId,
            lastRawKwh: newRaw,
            offsetKwh: nextOffset,
            lifetimeKwh: Number((nextOffset + newRaw).toFixed(4)),
            resetCount: existing.resetCount + 1,
            lastResetAt: sampledAt,
            updatedAt: sampledAt
          };
        } else {
          // Noisy dip or partial drop: ignore decrease and keep monotonic counter state
          deltaKwh = 0;
          nextCounter = {
            deviceId,
            channelId,
            lastRawKwh: existing.lastRawKwh,
            offsetKwh: existing.offsetKwh,
            lifetimeKwh: existing.lifetimeKwh,
            resetCount: existing.resetCount,
            lastResetAt: existing.lastResetAt,
            updatedAt: sampledAt
          };
        }
      }

      this.energyRepo.upsertCounter(nextCounter);

      const sample: EnergySampleRecord = {
        deviceId,
        channelId,
        watt: meter.watt ?? null,
        voltage: meter.voltage ?? null,
        currentMa: meter.currentMa ?? null,
        pf: meter.pf ?? null,
        rawKwh: newRaw,
        deltaKwh,
        lifetimeKwh: nextCounter.lifetimeKwh,
        isResetDetected: resetDetected,
        sampledAt
      };
      const id = this.energyRepo.insertSample(sample);

      return {
        sample: { ...sample, id },
        counter: nextCounter,
        resetDetected,
        previousRawKwh
      };
    });
  }
}
