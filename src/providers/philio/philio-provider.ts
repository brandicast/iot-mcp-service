import type {
  CommandResult,
  DeviceCommand,
  DeviceIdentity,
  NormalizedDeviceSnapshot,
  ProviderHealthStatus,
  SceneSummary
} from '../../domain/models.js';
import type { IoTProvider, ProviderEventSink } from '../../domain/provider.js';
import { GatewayError } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import { normalizeMac } from '../../shared/validation.js';
import { PhilioCgiClient } from './cgi-client.js';
import { PhilioCommandQueue } from './command-queue.js';
import type { PhilioConfig } from './config.js';
import {
  decodeDeviceSnapshot,
  decodeEventLogEntry,
  parseJsonGetAllMetadata,
  type GatewayMetadata,
  type RawPhilioEventLogEntry
} from './decoder.js';
import { PhilioTcpReceiver } from './tcp-receiver.js';

export interface PhilioProviderDeps {
  config: PhilioConfig;
  logger: Logger;
  cgiClient?: PhilioCgiClient;
  commandQueue?: PhilioCommandQueue;
  postSwitchRefreshDelayMs?: number;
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

  private eventSink: ProviderEventSink | null = null;
  private gatewayMac = '000000000000';
  private interfaceUid = 256;
  private gatewayModel: string | null = null;
  private gatewayFw: string | null = null;
  private gatewayUptime: string | null = null;
  private gatewayMemusage: string | null = null;
  private gatewayName: string | null = null;
  private lastSyncAt: number | null = null;
  private lastError: string | null = null;
  private lastEventSeq = 0;
  private cachedMetadata: GatewayMetadata = {
    roomByUid: new Map(),
    targetNames: new Map(),
    scenes: []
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
      onEvent: (mac, entry, receivedAtMs) => this.handleTcpEvent(mac, entry, receivedAtMs)
    });
    this.postSwitchRefreshDelayMs = deps.postSwitchRefreshDelayMs ?? 500;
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
    }

    if (allMeta) {
      this.cachedMetadata = parseJsonGetAllMetadata(allMeta, this.homeId);
    }

    const rawDevices = Array.isArray(devRes.device) ? devRes.device : [];
    const now = Date.now();

    const snapshots = rawDevices.map((rawDevice) =>
      decodeDeviceSnapshot({
        gatewayMac: this.gatewayMac,
        interfaceUid: this.interfaceUid,
        homeId: this.homeId,
        rawDevice,
        metadata: this.cachedMetadata,
        importNames: this.config.importGatewayNames,
        nowMs: now
      })
    );

    for (const snap of snapshots) {
      this.eventSink?.ingestSnapshot(snap);
    }

    this.lastSyncAt = now;
    this.lastError = null;
    this.logger.info('Philio gateway device sync completed', {
      homeId: this.homeId,
      deviceCount: snapshots.length,
      scenesCount: this.cachedMetadata.scenes.length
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
        // Query switch & meter/sensor best-effort, then pull full device object
        await this.cgi.sdkCommand({ cmd: 'getswitch', uid, chid }).catch(() => null);
        await this.cgi.sdkCommand({ cmd: 'getmeter', uid, val: 2 }).catch(() => null);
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
        if (this.postSwitchRefreshDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.postSwitchRefreshDelayMs));
        }
        updatedSnapshot = await this.refreshDeviceState(command.device).catch(() => null);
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
        if (this.postSwitchRefreshDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.postSwitchRefreshDelayMs));
        }
        updatedSnapshot = await this.refreshDeviceState(command.device).catch(() => null);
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
      this.cachedMetadata = parseJsonGetAllMetadata(allMeta, this.homeId);
    } catch {
      // Fall back to cached scenes when offline
    }
    return this.cachedMetadata.scenes;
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

    const normalized = decodeEventLogEntry({
      gatewayMac: effectiveMac,
      homeId: this.homeId,
      entry,
      receivedAtMs
    });

    this.eventSink?.ingestEvent(normalized);
  }

  private async periodicCheck(): Promise<void> {
    try {
      await this.catchUpEvents();
      const status = await this.cgi.getGatewayStatus();
      this.gatewayUptime = status.uptime;
      this.gatewayMemusage = status.memusage;
      if (status.swVersion) this.gatewayFw = status.swVersion;
      if (status.gatewayName) this.gatewayName = status.gatewayName;
      this.lastError = null;
    } catch (err) {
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
