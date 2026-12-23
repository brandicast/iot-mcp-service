import type {
  CommandResult,
  DeviceCommand,
  DeviceIdentity,
  NormalizedChannelSnapshot,
  NormalizedDeviceSnapshot,
  ProviderHealthStatus,
  RoutineSummary,
  SceneSummary
} from '../../domain/models.js';
import type { IoTProvider, ProviderEventSink } from '../../domain/provider.js';
import { GatewayError } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import { toEpochMs } from '../../shared/time.js';
import { normalizeMac } from '../../shared/validation.js';
import { PhilioCgiClient } from './cgi-client.js';
import { PhilioCommandQueue } from './command-queue.js';
import type { PhilioConfig } from './config.js';
import {
  decodeDeviceSnapshot,
  decodeEventLogEntry,
  decodeMacroEventEntry,
  isCorruptedPhilioMeter,
  parseJsonGetAllMetadata,
  type GatewayMetadata,
  type RawPhilioDevice,
  type RawPhilioEventLogEntry,
  type RawPhilioMacroEventEntry
} from './decoder.js';
import { PhilioTcpReceiver } from './tcp-receiver.js';

export interface PhilioProviderDeps {
  config: PhilioConfig;
  logger: Logger;
  cgiClient?: PhilioCgiClient;
  commandQueue?: PhilioCommandQueue;
  postSwitchRefreshDelayMs?: number;
  corruptedMeterPollDelayMs?: number;
  corruptedMeterVerifyCooldownMs?: number;
}

interface CorruptedMeterState {
  channelId: string;
  lastTrueKwh: number;
  lastWatt: number | null;
  lastCalibratedAt: number;
  lastVerifyAt: number;
  verifyInFlight: boolean;
  suppressEventsUntilMs: number;
}

/**
 * Philio Gateway IoTProvider (Channel A TCP 9613 + Channel B HTTP CGI + RF Busy Queue).
 */
export class PhilioProvider implements IoTProvider {
  readonly id = 'philio';
  readonly homeId: string;

  private readonly config: PhilioConfig;
  private readonly logger: Logger;
  private readonly cgi: PhilioCgiClient;
  private readonly queue: PhilioCommandQueue;
  private readonly tcpReceiver: PhilioTcpReceiver;
  private readonly postSwitchRefreshDelayMs: number;
  private readonly corruptedMeterPollDelayMs: number;
  private readonly corruptedMeterVerifyCooldownMs: number;
  private readonly corruptedMeterState = new Map<number, CorruptedMeterState>();

  private eventSink: ProviderEventSink | null = null;
  private gatewayMac = '000000000000';
  private interfaceUid = 256;
  private gatewayModel: string | null = null;
  private gatewayFw: string | null = null;
  private gatewayUptime: string | null = null;
  private gatewayMemusage: string | null = null;
  private gatewayName: string | null = null;
  private gatewaySocketAddr: string | null = null;
  private gatewaySocketPort: string | null = null;
  private gatewaySocketSec: string | null = null;
  private lastSyncAt: number | null = null;
  private lastCheckAt: number | null = null;
  private lastError: string | null = null;
  private lastEventSeq = 0;
  private cachedMetadata: GatewayMetadata = {
    roomByUid: new Map(),
    targetNames: new Map(),
    scenes: [],
    routines: []
  };
  private syncTimer: NodeJS.Timeout | null = null;

  constructor(deps: PhilioProviderDeps) {
    this.config = deps.config;
    this.homeId = deps.config.homeId;
    this.logger = deps.logger;
    this.cgi =
      deps.cgiClient ??
      new PhilioCgiClient({
        host: deps.config.gatewayHost,
        port: deps.config.gatewayPort,
        user: deps.config.gatewayUser,
        pass: deps.config.gatewayPass,
        timeoutMs: deps.config.gatewayTimeoutMs,
        logger: deps.logger
      });

    this.queue =
      deps.commandQueue ??
      new PhilioCommandQueue({
        maxRetries: deps.config.queueMaxRetries,
        logger: deps.logger
      });

    this.tcpReceiver = new PhilioTcpReceiver({
      host: deps.config.tcpHost,
      port: deps.config.tcpPort,
      maxBufferBytes: deps.config.tcpMaxBufferBytes,
      logger: deps.logger,
      onEvent: (mac, entry, receivedAtMs) => this.handleTcpEvent(mac, entry, receivedAtMs),
      onMacroEvent: (mac, entry, receivedAtMs) =>
        this.handleTcpMacroEvent(mac, entry, receivedAtMs)
    });
    this.postSwitchRefreshDelayMs = deps.postSwitchRefreshDelayMs ?? 500;
    this.corruptedMeterPollDelayMs = deps.corruptedMeterPollDelayMs ?? 250;
    this.corruptedMeterVerifyCooldownMs = deps.corruptedMeterVerifyCooldownMs ?? 15_000;
  }

  setEventSink(sink: ProviderEventSink): void {
    this.eventSink = sink;
  }

  async start(): Promise<void> {
    await this.tcpReceiver.start();

    try {
      await this.syncDevices();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.logger.warn('Initial Philio gateway sync failed; continuing in degraded mode', {
        host: this.config.gatewayHost,
        error: this.lastError
      });
    }

    if (this.config.syncIntervalMs > 0) {
      this.syncTimer = setInterval(() => {
        void this.periodicCheck();
      }, this.config.syncIntervalMs);
      this.syncTimer.unref();
    }
  }

  async dispose(): Promise<void> {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    await this.queue.drain(5000);
    await this.tcpReceiver.stop();
  }

  async syncDevices(): Promise<NormalizedDeviceSnapshot[]> {
    const ifaceRes = await this.cgi.sdkCommand({ cmd: 'getinterface', uid: 0 });
    const iface = ifaceRes.iface?.[0];
    if (iface?.uid) {
      this.interfaceUid = iface.uid;
    }

    const hwObj = Array.isArray(ifaceRes.hw) ? ifaceRes.hw[0] : ifaceRes.hw;
    if (hwObj?.mac) {
      this.gatewayMac = normalizeMac(hwObj.mac);
    }
    if (hwObj?.model) {
      this.gatewayModel = hwObj.model;
    }
    if (hwObj?.version) {
      this.gatewayFw = hwObj.revision ? `${hwObj.version}.${hwObj.revision}` : hwObj.version;
    }

    const [devRes, allMeta, status] = await Promise.all([
      this.cgi.sdkCommand({ cmd: 'getdevice', uid: this.interfaceUid }),
      this.cgi.networkJson('jsongetall').catch(() => null),
      this.cgi.getGatewayStatus().catch(() => null)
    ]);

    if (status) {
      this.gatewayUptime = status.uptime;
      this.gatewayMemusage = status.memusage;
      if (status.swVersion) this.gatewayFw = status.swVersion;
      this.gatewayName = status.gatewayName;
      this.gatewaySocketAddr = status.socketAddr;
      this.gatewaySocketPort = status.socketPort;
      this.gatewaySocketSec = status.socketSec;
    }

    if (allMeta) {
      this.cachedMetadata = parseJsonGetAllMetadata(allMeta, this.homeId, this.gatewayMac);
    }

    const rawDevices = Array.isArray(devRes.device) ? devRes.device : [];
    const now = Date.now();

    const snapshots = rawDevices.map((rawDevice) => {
      const snap = decodeDeviceSnapshot({
        gatewayMac: this.gatewayMac,
        interfaceUid: this.interfaceUid,
        homeId: this.homeId,
        rawDevice,
        metadata: this.cachedMetadata,
        importNames: this.config.importGatewayNames,
        nowMs: now
      });
      const cmState = this.corruptedMeterState.get(rawDevice.uid);
      if (cmState && cmState.lastWatt !== null) {
        const ch = snap.channels.find((c) => c.channelId === cmState.channelId);
        if (ch && ch.capability === 'switch') {
          ch.numericValue = cmState.lastWatt;
          ch.unit = 'W';
        }
      }
      return snap;
    });

    for (const snap of snapshots) {
      this.eventSink?.ingestSnapshot(snap);
    }

    // One-time startup calibration for devices whose Gateway meter struct is corrupted (e.g. PAN03)
    for (const rawDevice of rawDevices) {
      if (this.corruptedMeterState.has(rawDevice.uid)) continue;
      const rawCh = (rawDevice.channel ?? []).find((c) => isCorruptedPhilioMeter(c.meter));
      if (rawCh) {
        await this.calibrateCorruptedMeterDevice(rawDevice, String(rawCh.chid ?? 0));
      }
    }

    this.lastSyncAt = now;
    this.lastCheckAt = now;
    this.lastError = null;
    this.logger.info('Philio gateway device sync completed', {
      homeId: this.homeId,
      deviceCount: snapshots.length,
      scenesCount: this.cachedMetadata.scenes.length,
      routinesCount: this.cachedMetadata.routines.length
    });
    return snapshots;
  }

  async refreshDeviceState(device: DeviceIdentity): Promise<NormalizedDeviceSnapshot | null> {
    if (device.powerSource === 'battery') {
      return null;
    }
    const uid = parseUidFromExternalId(device.externalId);
    const devRes = await this.cgi.sdkCommand({ cmd: 'getdevice', uid });
    const rawDev = devRes.device?.[0];
    if (!rawDev) return null;

    if (this.corruptedMeterState.has(uid)) {
      const state = this.corruptedMeterState.get(uid)!;
      const calibrated = await this.calibrateCorruptedMeterDevice(rawDev, state.channelId);
      if (calibrated) return calibrated;
    }

    const snap = decodeDeviceSnapshot({
      gatewayMac: this.gatewayMac,
      interfaceUid: this.interfaceUid,
      homeId: this.homeId,
      rawDevice: rawDev,
      metadata: this.cachedMetadata,
      importNames: this.config.importGatewayNames
    });
    this.eventSink?.ingestSnapshot(snap);
    return snap;
  }

  async executeCommand(command: DeviceCommand): Promise<CommandResult> {
    if (command.kind === 'trigger_scene') {
      await this.cgi.networkCommand('doscene', command.sceneTitle);
      return {
        status: 'ok',
        respCode: 100,
        message: `Triggered scene "${command.sceneTitle}"`
      };
    }

    const uid = parseUidFromExternalId(command.device.externalId);

    if (command.kind === 'refresh_state') {
      if (command.device.powerSource === 'battery') {
        return {
          status: 'rejected',
          message:
            'Battery sleeping devices cannot be polled actively (SDK prohibits getswitch on battery nodes)'
        };
      }

      const chid = Number(command.channelId ?? 0) || 0;
      await this.queue.enqueue(`refresh:${uid}`, async () => {
        // Query switch & meter (both kWh and Watt) / sensor best-effort, then pull full device object.
        // Skip raw getmeter for corrupted-meter devices (e.g. PAN03); refreshDeviceState calibrates them safely.
        await this.cgi.sdkCommand({ cmd: 'getswitch', uid, chid }).catch(() => null);
        if (!this.corruptedMeterState.has(uid)) {
          await this.cgi.sdkCommand({ cmd: 'getmeter', uid, val: 0 }).catch(() => null);
          await this.cgi.sdkCommand({ cmd: 'getmeter', uid, val: 2 }).catch(() => null);
        }
        await this.cgi.sdkCommand({ cmd: 'getsensorval', uid }).catch(() => null);
      });

      const updatedSnapshot = await this.refreshDeviceState(command.device);
      return {
        status: 'ok',
        respCode: 100,
        message: `Refreshed state for UID ${uid}`,
        updatedSnapshot
      };
    }

    if (command.kind === 'switch') {
      const chid = Number(command.channelId) || 0;
      const val = command.state === 'on' ? 255 : 0;
      await this.queue.enqueue(`switch:${uid}:${chid}:${command.state}`, () =>
        this.cgi.sdkCommand({ cmd: 'switch', uid, chid, val })
      );

      let updatedSnapshot: NormalizedDeviceSnapshot | null = null;
      if (command.device.powerSource !== 'battery') {
        const expectOn = command.state === 'on';
        updatedSnapshot = await this.refreshAfterSwitchOrDimmer(
          command.device,
          uid,
          chid,
          (ch) => (expectOn ? (ch.basicValue ?? 0) > 0 : (ch.basicValue ?? 0) === 0)
        );
      }

      return {
        status: 'ok',
        respCode: 100,
        message: `Switch UID ${uid} ch ${chid} set to ${command.state}`,
        updatedSnapshot
      };
    }

    if (command.kind === 'dimmer') {
      const chid = Number(command.channelId) || 0;
      const val = Math.max(0, Math.min(100, Math.round(command.level)));
      await this.queue.enqueue(`dimmer:${uid}:${chid}:${val}`, () =>
        this.cgi.sdkCommand({ cmd: 'switch', uid, chid, val })
      );

      let updatedSnapshot: NormalizedDeviceSnapshot | null = null;
      if (command.device.powerSource !== 'battery') {
        updatedSnapshot = await this.refreshAfterSwitchOrDimmer(
          command.device,
          uid,
          chid,
          (ch) => (ch.basicValue ?? -1) === val
        );
      }

      return {
        status: 'ok',
        respCode: 100,
        message: `Dimmer UID ${uid} ch ${chid} set to ${val}%`,
        updatedSnapshot
      };
    }

    if (command.kind === 'set_config') {
      await this.queue.enqueue(`setconfig:${uid}:${command.paramKey}`, () =>
        this.cgi.sdkCommand({
          cmd: 'setconfig',
          uid,
          datas: [
            {
              key: String(command.paramKey),
              val: String(command.value),
              size: String(command.size)
            }
          ]
        })
      );

      if (command.device.powerSource === 'battery') {
        return {
          status: 'queued',
          respCode: 100,
          message: `Config parameter ${command.paramKey}=${command.value} queued on gateway for battery device UID ${uid} (applies on next wakeup)`
        };
      }

      return {
        status: 'ok',
        respCode: 100,
        message: `Config parameter ${command.paramKey}=${command.value} applied to UID ${uid}`
      };
    }

    return {
      status: 'rejected',
      message: `Unsupported command`
    };
  }

  async listScenes(): Promise<SceneSummary[]> {
    try {
      const allMeta = await this.cgi.networkJson('jsongetall');
      this.cachedMetadata = parseJsonGetAllMetadata(allMeta, this.homeId, this.gatewayMac);
    } catch {
      // Fall back to cached scenes when offline
    }
    return this.cachedMetadata.scenes;
  }

  async listRoutines(): Promise<RoutineSummary[]> {
    try {
      const allMeta = await this.cgi.networkJson('jsongetall');
      this.cachedMetadata = parseJsonGetAllMetadata(allMeta, this.homeId, this.gatewayMac);
    } catch {
      // Fall back to cached routines when offline
    }
    return this.cachedMetadata.routines;
  }

  async catchUpEvents(): Promise<number> {
    const arg = this.lastEventSeq > 0 ? this.lastEventSeq : undefined;
    const res = await this.cgi.networkJson<{
      gateway_app_star?: number;
      eventLog?: RawPhilioEventLogEntry[];
    }>('jsongetevent', arg);

    if (typeof res.gateway_app_star === 'number' && res.gateway_app_star !== 0) {
      this.logger.warn('Philio Gateway App restart detected; resetting event seq and resyncing', {
        gateway_app_star: res.gateway_app_star
      });
      this.lastEventSeq = 0;
      await this.syncDevices();
      return 0;
    }

    const log = Array.isArray(res.eventLog) ? res.eventLog : [];
    const sorted = [...log].sort((a, b) => {
      const tsA = (a.timeStamp ?? 0) * 1000 + (a.timeStamp_ms ?? 0);
      const tsB = (b.timeStamp ?? 0) * 1000 + (b.timeStamp_ms ?? 0);
      if (tsA !== tsB) return tsA - tsB;
      return (a.sequence ?? 0) - (b.sequence ?? 0);
    });
    const now = Date.now();
    for (const entry of sorted) {
      this.handleTcpEvent(this.gatewayMac, entry, now);
    }
    return sorted.length;
  }

  getHealth(): ProviderHealthStatus {
    const tcp = this.tcpReceiver.getStats();
    const healthy = tcp.listening && this.lastError === null;
    const gatewaySocketTarget =
      this.gatewaySocketAddr && this.gatewaySocketPort
        ? `${this.gatewaySocketAddr}:${this.gatewaySocketPort}`
        : this.gatewaySocketAddr;

    return {
      provider: this.id,
      homeId: this.homeId,
      status: healthy ? 'healthy' : tcp.listening ? 'degraded' : 'offline',
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError ?? this.queue.getLastError(),
      details: {
        gatewayHost: this.config.gatewayHost,
        gatewayMac: this.gatewayMac,
        gatewayModel: this.gatewayModel,
        gatewayFw: this.gatewayFw,
        gatewayName: this.gatewayName,
        gatewayUptime: this.gatewayUptime,
        gatewayMemusage: this.gatewayMemusage,
        tcp,
        commandQueue: {
          pending: this.queue.pendingCount,
          inFlight: this.queue.inFlight
        },
        channelA: {
          listening: tcp.listening,
          listenHost: tcp.host,
          listenPort: tcp.port,
          connectedClients: tcp.connectedClients,
          packetsReceived: tcp.packetsReceived,
          eventsDecoded: tcp.eventsDecoded,
          parseErrors: tcp.parseErrors,
          lastPacketAt: tcp.lastPacketAt,
          lastRemoteIp: tcp.lastRemoteIp,
          gatewaySocketTarget,
          gatewaySocketSec: this.gatewaySocketSec
        },
        channelB: {
          status: this.lastError === null ? 'ok' : 'error',
          gatewayHost: this.config.gatewayHost,
          gatewayPort: this.config.gatewayPort,
          lastSyncAt: this.lastSyncAt,
          lastCheckAt: this.lastCheckAt,
          syncIntervalMs: this.config.syncIntervalMs,
          commandQueue: {
            pending: this.queue.pendingCount,
            inFlight: this.queue.inFlight
          },
          lastError: this.lastError ?? this.queue.getLastError()
        }
      }
    };
  }

  private handleTcpEvent(mac: string, entry: RawPhilioEventLogEntry, receivedAtMs: number): void {
    const effectiveMac = mac && mac !== '000000000000' ? normalizeMac(mac) : this.gatewayMac;
    if (effectiveMac !== '000000000000' && this.gatewayMac === '000000000000') {
      this.gatewayMac = effectiveMac;
    }

    if (typeof entry.sequence === 'number' && entry.sequence > this.lastEventSeq) {
      this.lastEventSeq = entry.sequence;
    }

    const eventCodeNum = Number(entry.eventCode);
    if (eventCodeNum === 4804 && isCorruptedPhilioMeter(entry.meter)) {
      const state = this.corruptedMeterState.get(entry.uid);
      if (state) {
        let occurredAt = toEpochMs(entry.timeStamp, receivedAtMs);
        if (
          typeof entry.timeStamp_ms === 'number' &&
          entry.timeStamp_ms >= 0 &&
          entry.timeStamp_ms < 1000
        ) {
          occurredAt += entry.timeStamp_ms;
        }

        const isPreCalibration = occurredAt < state.lastCalibratedAt - 5_000;
        const isSuppressedEcho = receivedAtMs < state.suppressEventsUntilMs;

        if (!isPreCalibration && !isSuppressedEcho) {
          const rawVal =
            typeof entry.meter?.kwh === 'number' &&
            Number.isFinite(entry.meter.kwh) &&
            entry.meter.kwh >= 0
              ? Number((entry.meter.kwh * 0.01).toFixed(4))
              : null;

          if (rawVal !== null) {
            // Branch A: value < baseline kWh -> guaranteed instantaneous Watt (0 RF calls)
            if (rawVal < state.lastTrueKwh - 0.005) {
              const watt = Number(rawVal.toFixed(2));
              state.lastWatt = watt;
              const base = decodeEventLogEntry({
                gatewayMac: effectiveMac,
                homeId: this.homeId,
                entry,
                receivedAtMs
              });
              this.eventSink?.ingestEvent({
                ...base,
                meter: { watt },
                numericValue: watt,
                unit: 'W',
                stateText: `${watt} W`,
                summary: `Meter report (PAN03): ${watt} W`
              });
              return;
            }

            // Branch B: value matches baseline kWh -> steady kWh (0 RF calls)
            if (Math.abs(rawVal - state.lastTrueKwh) <= 0.005) {
              const base = decodeEventLogEntry({
                gatewayMac: effectiveMac,
                homeId: this.homeId,
                entry,
                receivedAtMs
              });
              this.eventSink?.ingestEvent({
                ...base,
                meter: {
                  ...(state.lastWatt !== null ? { watt: state.lastWatt } : {}),
                  kwh: rawVal
                },
                numericValue: state.lastWatt ?? rawVal,
                unit: state.lastWatt !== null ? 'W' : 'kWh',
                stateText: `${rawVal} kWh`,
                summary: `Meter report (PAN03): ${rawVal} kWh`
              });
              return;
            }

            // Branch C: value > baseline kWh -> could be real kWh increment OR >23W load; verify once
            if (
              !state.verifyInFlight &&
              receivedAtMs - state.lastVerifyAt >= this.corruptedMeterVerifyCooldownMs
            ) {
              void this.verifyCorruptedMeterHighValue(effectiveMac, entry, rawVal, receivedAtMs);
              return;
            }
          }
        }
      }
    }

    const normalized = decodeEventLogEntry({
      gatewayMac: effectiveMac,
      homeId: this.homeId,
      entry,
      receivedAtMs
    });

    this.eventSink?.ingestEvent(normalized);
  }

  private handleTcpMacroEvent(
    mac: string,
    entry: RawPhilioMacroEventEntry,
    receivedAtMs: number
  ): void {
    const effectiveMac = mac && mac !== '000000000000' ? normalizeMac(mac) : this.gatewayMac;
    if (effectiveMac !== '000000000000' && this.gatewayMac === '000000000000') {
      this.gatewayMac = effectiveMac;
    }

    const normalized = decodeMacroEventEntry({
      gatewayMac: effectiveMac,
      homeId: this.homeId,
      entry,
      receivedAtMs
    });
    this.eventSink?.ingestEvent(normalized);
  }

  private async calibrateCorruptedMeterDevice(
    rawDevice: RawPhilioDevice,
    channelId: string
  ): Promise<NormalizedDeviceSnapshot | null> {
    const uid = rawDevice.uid;
    const prev = this.corruptedMeterState.get(uid);
    const placeholder: CorruptedMeterState = prev ?? {
      channelId,
      lastTrueKwh: 0,
      lastWatt: null,
      lastCalibratedAt: Date.now(),
      lastVerifyAt: 0,
      verifyInFlight: true,
      suppressEventsUntilMs: Date.now() + 10_000
    };
    placeholder.verifyInFlight = true;
    placeholder.suppressEventsUntilMs = Date.now() + 10_000;
    this.corruptedMeterState.set(uid, placeholder);

    try {
      let trueKwh: number | null = prev?.lastTrueKwh ?? null;
      let trueWatt: number | null = prev?.lastWatt ?? null;

      await this.queue.enqueue(`calibrate-meter:${uid}`, async () => {
        const kwhVal = await this.readCorruptedMeterValue(uid, channelId, 0);
        if (kwhVal !== null) trueKwh = kwhVal;
        const wattVal = await this.readCorruptedMeterValue(uid, channelId, 2);
        if (wattVal !== null) trueWatt = wattVal;
      });

      const now = Date.now();
      if (trueKwh === null) {
        if (!prev) this.corruptedMeterState.delete(uid);
        return null;
      }

      this.corruptedMeterState.set(uid, {
        channelId,
        lastTrueKwh: prev ? Math.max(prev.lastTrueKwh, trueKwh) : trueKwh,
        lastWatt: trueWatt,
        lastCalibratedAt: prev ? prev.lastCalibratedAt : now,
        lastVerifyAt: now,
        verifyInFlight: false,
        suppressEventsUntilMs: now + Math.min(5_000, this.corruptedMeterVerifyCooldownMs)
      });

      const snap = decodeDeviceSnapshot({
        gatewayMac: this.gatewayMac,
        interfaceUid: this.interfaceUid,
        homeId: this.homeId,
        rawDevice,
        metadata: this.cachedMetadata,
        importNames: this.config.importGatewayNames,
        nowMs: now
      });

      const targetCh = snap.channels.find((c) => c.channelId === channelId);
      if (targetCh) {
        targetCh.meter = {
          ...(trueWatt !== null ? { watt: trueWatt } : {}),
          kwh: trueKwh
        };
        if (trueWatt !== null) {
          targetCh.numericValue = trueWatt;
          targetCh.unit = 'W';
        }
        targetCh.lastReportAt = now;
      }

      this.eventSink?.ingestSnapshot(snap);
      this.logger.info('Calibrated corrupted Philio meter baseline', {
        uid,
        channelId,
        trueKwh,
        trueWatt
      });
      return snap;
    } catch (err) {
      if (!prev) {
        this.corruptedMeterState.delete(uid);
      } else {
        prev.verifyInFlight = false;
      }
      this.logger.warn('Failed to calibrate corrupted Philio meter device', {
        uid,
        error: err instanceof Error ? err.message : String(err)
      });
      return null;
    }
  }

  private async refreshAfterSwitchOrDimmer(
    device: DeviceIdentity,
    uid: number,
    chid: number,
    expectMatch: (ch: NormalizedChannelSnapshot) => boolean
  ): Promise<NormalizedDeviceSnapshot | null> {
    if (this.postSwitchRefreshDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.postSwitchRefreshDelayMs));
    }
    let snap = await this.refreshDeviceState(device).catch(() => null);
    const ch =
      snap?.channels.find((c) => c.channelId === String(chid)) ?? snap?.channels[0];

    // If Gateway cache didn't update (e.g., PAN15 lacks unsolicited status push), poll getswitch actively
    if (!ch || !expectMatch(ch)) {
      await this.queue
        .enqueue(`post-switch-poll:${uid}:${chid}`, () =>
          this.cgi.sdkCommand({ cmd: 'getswitch', uid, chid })
        )
        .catch(() => null);
      if (this.postSwitchRefreshDelayMs > 0) {
        await new Promise((r) => setTimeout(r, Math.min(this.postSwitchRefreshDelayMs, 250)));
      }
      snap = (await this.refreshDeviceState(device).catch(() => null)) ?? snap;
    }

    return snap;
  }

  private async readCorruptedMeterValue(
    uid: number,
    channelId: string,
    scaleVal: 0 | 2
  ): Promise<number | null> {
    await this.cgi.sdkCommand({ cmd: 'getmeter', uid, val: scaleVal });
    if (this.corruptedMeterPollDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.corruptedMeterPollDelayMs));
    }
    const devRes = await this.cgi.sdkCommand({ cmd: 'getdevice', uid });
    const ch = devRes.device?.[0]?.channel?.find((c) => String(c.chid ?? 0) === channelId);
    const raw = ch?.meter?.kwh;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
      return Number((raw * 0.01).toFixed(scaleVal === 0 ? 4 : 2));
    }
    return null;
  }

  private async verifyCorruptedMeterHighValue(
    effectiveMac: string,
    entry: RawPhilioEventLogEntry,
    rawVal: number,
    receivedAtMs: number
  ): Promise<void> {
    const state = this.corruptedMeterState.get(entry.uid);
    if (!state) return;

    state.verifyInFlight = true;
    state.lastVerifyAt = Date.now();
    state.suppressEventsUntilMs = Date.now() + 8_000;

    try {
      let verifiedKwh: number | null = null;
      let confirmedJump = true;

      await this.queue.enqueue(`verify-meter:${entry.uid}`, async () => {
        verifiedKwh = await this.readCorruptedMeterValue(entry.uid, state.channelId, 0);
        if (
          verifiedKwh !== null &&
          Math.abs(rawVal - verifiedKwh) <= 0.02 &&
          verifiedKwh - state.lastTrueKwh > 0.5
        ) {
          const confirmKwh = await this.readCorruptedMeterValue(entry.uid, state.channelId, 0);
          confirmedJump = confirmKwh !== null && Math.abs(confirmKwh - verifiedKwh) <= 0.02;
        }
      });

      const doneAt = Date.now();
      state.suppressEventsUntilMs =
        doneAt + Math.min(5_000, this.corruptedMeterVerifyCooldownMs);

      const base = decodeEventLogEntry({
        gatewayMac: effectiveMac,
        homeId: this.homeId,
        entry,
        receivedAtMs
      });

      if (verifiedKwh !== null && Math.abs(rawVal - verifiedKwh) <= 0.02 && confirmedJump) {
        state.lastTrueKwh = Math.max(state.lastTrueKwh, verifiedKwh);
        this.eventSink?.ingestEvent({
          ...base,
          meter: {
            ...(state.lastWatt !== null ? { watt: state.lastWatt } : {}),
            kwh: verifiedKwh
          },
          numericValue: state.lastWatt ?? verifiedKwh,
          unit: state.lastWatt !== null ? 'W' : 'kWh',
          stateText: `${verifiedKwh} kWh`,
          summary: `Meter report (PAN03 verified kWh): ${verifiedKwh} kWh`
        });
      } else {
        // Never advance lastTrueKwh or write kwh when rawVal disagreed with verifiedKwh (race safety)
        const watt = Number(rawVal.toFixed(2));
        state.lastWatt = watt;
        this.eventSink?.ingestEvent({
          ...base,
          meter: { watt },
          numericValue: watt,
          unit: 'W',
          stateText: `${watt} W`,
          summary: `Meter report (PAN03 verified Watt): ${watt} W`
        });
      }
    } catch (err) {
      this.logger.warn('Failed to verify high PAN03 meter report', {
        uid: entry.uid,
        rawVal,
        error: err instanceof Error ? err.message : String(err)
      });
    } finally {
      state.verifyInFlight = false;
    }
  }

  private async periodicCheck(): Promise<void> {
    try {
      await this.catchUpEvents();
      const status = await this.cgi.getGatewayStatus();
      this.gatewayUptime = status.uptime;
      this.gatewayMemusage = status.memusage;
      if (status.swVersion) this.gatewayFw = status.swVersion;
      if (status.gatewayName) this.gatewayName = status.gatewayName;
      if (status.socketAddr !== null) this.gatewaySocketAddr = status.socketAddr;
      if (status.socketPort !== null) this.gatewaySocketPort = status.socketPort;
      if (status.socketSec !== null) this.gatewaySocketSec = status.socketSec;
      this.lastCheckAt = Date.now();
      this.lastError = null;
    } catch (err) {
      this.lastCheckAt = Date.now();
      this.lastError = err instanceof Error ? err.message : String(err);
      this.logger.warn('Philio periodic health/catch-up check failed', { error: this.lastError });
    }
  }
}

function parseUidFromExternalId(externalId: string): number {
  const parts = externalId.split(':');
  const uidStr = parts[parts.length - 1];
  const uid = Number(uidStr);
  if (!Number.isInteger(uid) || uid <= 0) {
    throw new GatewayError(`Invalid Philio externalId (expected mac:uid): ${externalId}`);
  }
  return uid;
}
