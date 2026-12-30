import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCoreConfig } from '../src/config/config.js';
import { loadPhilioConfig } from '../src/providers/philio/config.js';
import { parsePlugInReportIntervalMs } from '../src/providers/philio/decoder.js';
import { PhilioProvider } from '../src/providers/philio/philio-provider.js';
import { ProviderRegistry } from '../src/domain/provider.js';
import { EnergyTotalizer } from '../src/services/energy-totalizer.js';
import { IngestionService } from '../src/services/ingestion-service.js';
import { QueryService } from '../src/services/query-service.js';
import { createLogger } from '../src/shared/logger.js';
import { AuditRepository } from '../src/storage/audit-repo.js';
import { DeviceRepository } from '../src/storage/device-repo.js';
import { EnergyRepository } from '../src/storage/energy-repo.js';
import { EventRepository } from '../src/storage/event-repo.js';
import { createSqliteDatabase } from '../src/storage/sqlite.js';

interface MockPan15Gateway {
  port: number;
  sdkCalls: Array<{ cmd: string; uid?: number; val?: number; datas?: Array<{ key: string }> }>;
  setFailNode(val: 0 | 1): void;
  setLastBeatUtc(sec: number): void;
  setWattRaw(raw: number): void;
  setKwhRaw(raw: number): void;
  setBasicValue(val: number): void;
  setConfigVal(key: string, val: string | null): void;
  setGetSwitchAdvancesBeat(enabled: boolean): void;
  setHistoricalEvents(events: Array<Record<string, unknown>>): void;
  close(): Promise<void>;
}

async function startMockPan15Gateway(initial: {
  failNode: 0 | 1;
  lastBeatUtc: number;
  wattRaw?: number;
  kwhRaw?: number;
  basicValue?: number;
  configMap?: Record<string, string | null>;
}): Promise<MockPan15Gateway> {
  const sdkCalls: Array<{
    cmd: string;
    uid?: number;
    val?: number;
    datas?: Array<{ key: string }>;
  }> = [];
  let failNodeVal: 0 | 1 = initial.failNode;
  let lastBeatUtc = initial.lastBeatUtc;
  let wattRaw = initial.wattRaw ?? 400; // 40.0 W
  let kwhRaw = initial.kwhRaw ?? 31;    // 0.31 kWh
  let basicValue = initial.basicValue ?? 255;
  let getSwitchAdvancesBeat = false;
  let historicalEvents: Array<Record<string, unknown>> = [];
  const configMap = new Map<string, string | null>(
    Object.entries(initial.configMap ?? { '1': '720', '2': null })
  );

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');

    if (url.pathname === '/sdk.cgi' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const parsed = JSON.parse(form.get('json') || '{}') as {
        control: {
          cmd: string;
          uid?: number;
          val?: number;
          datas?: Array<{ key: string }>;
        };
      };
      const ctrl = parsed.control;
      sdkCalls.push(ctrl);

      res.writeHead(200, { 'Content-Type': 'application/json' });

      if (ctrl.cmd === 'getinterface') {
        res.end(
          JSON.stringify({
            control: { cmd: 'getinterface', respcode: 100, respmsg: 'OK', uid: 0 },
            iface: [{ uid: 256, protocol: 1, version: '5.0.6', panid: 'DCE84BE7', isrfbusy: 0 }],
            hw: { mac: '18CC23004AB4', model: 'PSC03', version: 'v1', revision: '597' }
          })
        );
        return;
      }

      if (ctrl.cmd === 'isfailnode') {
        if (ctrl.uid === 510) {
          // Virtual Switch ALL returns empty body on real gateway
          res.end('');
          return;
        }
        res.end(
          JSON.stringify({
            control: {
              cmd: 'isfailnode',
              respcode: 100,
              respmsg: 'OK',
              uid: ctrl.uid,
              val: ctrl.uid === 260 ? failNodeVal : 0
            }
          })
        );
        return;
      }

      if (ctrl.cmd === 'getconfig' && ctrl.uid === 260) {
        const key = String(ctrl.datas?.[0]?.key ?? '');
        const val = configMap.get(key);
        if (val === null || val === undefined) {
          // Real gateway returns empty body when unplugged / uncached
          res.end('');
          return;
        }
        res.end(
          JSON.stringify({
            control: {
              cmd: 'getconfig',
              respcode: 100,
              respmsg: 'OK',
              uid: 260,
              datas: [{ key, val }]
            }
          })
        );
        return;
      }

      if (ctrl.cmd === 'getswitch' && ctrl.uid === 260) {
        if (getSwitchAdvancesBeat) {
          lastBeatUtc = Math.floor(Date.now() / 1000) + 1;
        }
        res.end(
          JSON.stringify({
            control: { cmd: 'getswitch', respcode: 100, respmsg: 'OK', uid: 260 }
          })
        );
        return;
      }

      if (ctrl.cmd === 'getdevice') {
        const pan15 = {
          uid: 260,
          code: '01010128',
          battery: 255,
          rssi: -79,
          channel: [
            {
              chid: 0,
              functype: 22,
              ctrltype: 23,
              basicvalue: basicValue,
              lastbeattime_utc: lastBeatUtc,
              sensorunit: 5,
              meter: {
                current: 300,
                kwh: kwhRaw,
                pf: 99,
                voltage: 11770,
                watt: wattRaw
              }
            }
          ]
        };
        const virtualAll = {
          uid: 510,
          code: '01010000',
          battery: 255,
          channel: [
            {
              chid: 0,
              functype: 23,
              ctrltype: 23,
              basicvalue: 0,
              lastbeattime_utc: Math.floor(Date.now() / 1000)
            }
          ]
        };
        res.end(
          JSON.stringify({
            control: { cmd: 'getdevice', respcode: 100, respmsg: 'OK', uid: ctrl.uid },
            device: ctrl.uid === 260 ? [pan15] : [pan15, virtualAll]
          })
        );
        return;
      }

      res.end(JSON.stringify({ control: { cmd: ctrl.cmd, respcode: 100, respmsg: 'OK' } }));
      return;
    }

    if (url.pathname === '/network.cgi') {
      const q = url.search.slice(1);
      if (q.startsWith('jsongetall')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            rooms: [{ title: '客廳', targets: [{ dev: 260, ch: 0, if: 256 }] }],
            targetNames: { '256.260.0': '外接插座' },
            scenes: []
          })
        );
        return;
      }
      if (q.startsWith('jsongetevent')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ eventLog: historicalEvents }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK<br>done');
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolveReady) => server.listen(0, '127.0.0.1', resolveReady));
  const addr = server.address() as net.AddressInfo;

  return {
    port: addr.port,
    sdkCalls,
    setFailNode: (v) => {
      failNodeVal = v;
    },
    setLastBeatUtc: (sec) => {
      lastBeatUtc = sec;
    },
    setWattRaw: (raw) => {
      wattRaw = raw;
    },
    setKwhRaw: (raw) => {
      kwhRaw = raw;
    },
    setBasicValue: (val) => {
      basicValue = val;
    },
    setConfigVal: (key, val) => {
      configMap.set(key, val);
    },
    setGetSwitchAdvancesBeat: (enabled) => {
      getSwitchAdvancesBeat = enabled;
    },
    setHistoricalEvents: (events) => {
      historicalEvents = events;
    },
    close: () => new Promise<void>((r) => server.close(() => r()))
  };
}

function sendTcpPacket(port: number, payload: Record<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      sock.write(`${JSON.stringify(payload)}\n`);
      sock.end();
      resolve();
    });
    sock.on('error', reject);
  });
}

function createTestHarness(gwPort: number) {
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
  const providerRegistry = new ProviderRegistry();
  const coreConfig = loadCoreConfig({});

  const now = Date.now();
  deviceRepo.upsertHome({
    homeId: 'home-main',
    name: 'Main',
    provider: 'philio',
    timezone: 'Asia/Taipei',
    createdAt: now
  });

  const philioConfig = loadPhilioConfig({
    PHILIO_ENABLED: 'true',
    PHILIO_HOME_ID: 'home-main',
    PHILIO_GATEWAY_HOST: '127.0.0.1',
    PHILIO_GATEWAY_PORT: String(gwPort),
    PHILIO_GATEWAY_USER: 'admin',
    PHILIO_GATEWAY_PASS: 'pass',
    PHILIO_TCP_HOST: '127.0.0.1',
    PHILIO_TCP_PORT: '0',
    PHILIO_SYNC_INTERVAL_MS: '0'
  });

  const provider = new PhilioProvider({
    config: philioConfig,
    logger,
    plugInPollDelayMs: 5,
    plugInOfflineMissCount: 2,
    plugInReprobeIntervalMs: 100
  });
  provider.setEventSink(ingestion);
  providerRegistry.register(provider);

  const queryService = new QueryService({
    deviceRepo,
    eventRepo,
    energyRepo,
    auditRepo,
    providerRegistry,
    config: coreConfig
  });

  return { db, deviceRepo, energyRepo, provider, queryService };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('Philio PAN15 plug-in offline detection & recovery', () => {
  it('computes reporting interval from Param 1 (5s) and Param 2 (10min) with fallback and 60s clamp', () => {
    expect(parsePlugInReportIntervalMs(720, null)).toBe(3_600_000);
    expect(parsePlugInReportIntervalMs(null, 6)).toBe(3_600_000);
    expect(parsePlugInReportIntervalMs(720, 3)).toBe(1_800_000);
    expect(parsePlugInReportIntervalMs(120, 6)).toBe(600_000);
    expect(parsePlugInReportIntervalMs(0, 0)).toBe(3_600_000);
    expect(parsePlugInReportIntervalMs(null, null, 1_234_000)).toBe(1_234_000);
    expect(parsePlugInReportIntervalMs(1, null)).toBe(60_000);
  });

  it('marks unplugged PAN15 offline on startup without faking off, excludes stale live watt, and skips virtual 01010000', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const gw = await startMockPan15Gateway({
      failNode: 1,
      lastBeatUtc: nowSec - 9_000,
      wattRaw: 400,
      kwhRaw: 31,
      basicValue: 255,
      configMap: { '1': '720', '2': null }
    });
    cleanups.push(() => gw.close());

    const h = createTestHarness(gw.port);
    cleanups.push(() => h.provider.dispose());
    cleanups.push(async () => h.db.close());

    await h.provider.start();

    // Must never call isfailnode on virtual Switch ALL (uid 510)
    expect(gw.sdkCalls.some((c) => c.cmd === 'isfailnode' && c.uid === 510)).toBe(false);
    expect(gw.sdkCalls.some((c) => c.cmd === 'isfailnode' && c.uid === 260)).toBe(true);

    const deviceId = 'philio:18CC23004AB4:260';
    const dev = h.deviceRepo.getDeviceById(deviceId);
    expect(dev).not.toBeNull();
    expect(dev!.onlineStatus).toBe('offline');
    // Option A: preserve last known switch state (255), NEVER fake off
    expect(dev!.channels[0]!.basicValue).toBe(255);
    expect(dev!.channels[0]!.stateText).toBe('on');
    // Preserve true last report timestamp instead of overwriting with probe/startup time
    const expectedLastBeatMs = (nowSec - 9_000) * 1000;
    expect(dev!.lastSeenAt).toBe(expectedLastBeatMs);

    const meta = JSON.parse(dev!.rawMetaJson) as Record<string, unknown>;
    expect(meta.isFailNode).toBe(true);
    expect(meta.reportIntervalSec).toBe(3600);

    // Subsequent offline reprobe and manual refresh must NEVER advance lastSeenAt
    await h.provider.checkPlugInLiveness(Date.now() + 1_000_000);
    await h.provider.refreshDeviceState({
      deviceId,
      homeId: 'home-main',
      provider: 'philio',
      externalId: '18CC23004AB4:260',
      powerSource: 'ac'
    });
    expect(h.deviceRepo.getDeviceById(deviceId)!.lastSeenAt).toBe(expectedLastBeatMs);

    // Must NOT ingest stale meter data when offline
    expect(h.energyRepo.getCounter(deviceId, '0')).toBeNull();
    const energy = h.queryService.getEnergyReport({ period: 'today' });
    expect(energy.totalLiveWatt).toBe(0);

    const overview = h.queryService.getOverviewSummary();
    expect(overview.activeSwitches).toHaveLength(0);
    expect(overview.switches.find((s) => s.deviceId === deviceId)?.onlineStatus).toBe('offline');
    expect(overview.switches.find((s) => s.deviceId === deviceId)?.watt).toBeNull();

    const alerts = h.queryService.getAlerts();
    expect(alerts.some((a) => a.type === 'fail_node' && a.deviceId === deviceId)).toBe(true);
  });

  it('transitions online->offline on missed intervals, ignores replayed catch-up, and recovers via reprobe or live TCP event', async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const gw = await startMockPan15Gateway({
      failNode: 0,
      lastBeatUtc: nowSec,
      wattRaw: 400,
      kwhRaw: 31,
      basicValue: 255,
      configMap: { '1': '720', '2': '6' } // 3600s interval -> 2 misses = 7200s
    });
    cleanups.push(() => gw.close());

    const h = createTestHarness(gw.port);
    cleanups.push(() => h.provider.dispose());
    cleanups.push(async () => h.db.close());

    await h.provider.start();
    const deviceId = 'philio:18CC23004AB4:260';

    expect(h.deviceRepo.getDeviceById(deviceId)!.onlineStatus).toBe('online');
    expect(h.queryService.getEnergyReport({ period: 'today' }).totalLiveWatt).toBe(40);
    expect(h.queryService.getOverviewSummary().activeSwitches).toHaveLength(1);

    // 1. Simulate unplugging and 2 missed intervals (7300s elapsed)
    gw.setFailNode(1);
    await h.provider.checkPlugInLiveness(nowMs + 7_300_000);
    expect(gw.sdkCalls.some((c) => c.cmd === 'getswitch' && c.uid === 260)).toBe(true);

    let dev = h.deviceRepo.getDeviceById(deviceId)!;
    expect(dev.onlineStatus).toBe('offline');
    expect(dev.channels[0]!.basicValue).toBe(255);
    expect(dev.lastSeenAt).toBe(nowSec * 1000);
    expect(h.queryService.getEnergyReport({ period: 'today' }).totalLiveWatt).toBe(0);
    expect(h.queryService.getEnergyReport({ period: 'today' }).items[0]!.latestWatt).toBeNull();
    expect(h.queryService.getOverviewSummary().activeSwitches).toHaveLength(0);

    // 2. Manual refreshDeviceState while unplugged keeps offline and preserves lastSeenAt
    const refreshed = await h.provider.refreshDeviceState({
      deviceId,
      homeId: 'home-main',
      provider: 'philio',
      externalId: '18CC23004AB4:260',
      powerSource: 'ac'
    });
    expect(refreshed?.onlineStatus).toBe('offline');
    expect(h.deviceRepo.getDeviceById(deviceId)!.onlineStatus).toBe('offline');
    expect(h.deviceRepo.getDeviceById(deviceId)!.lastSeenAt).toBe(nowSec * 1000);

    // 3. Replayed historical catch-up event (occurredAt <= lastSeenAt) must NOT flip back online
    gw.setHistoricalEvents([
      {
        uid: 260,
        channelID: 0,
        eventCode: 4804,
        dataUnit: 5,
        sequence: 1001,
        timeStamp: nowSec - 600,
        basicValue: 255,
        meter: { watt: 400, voltage: 11770, current: 300, pf: 99, kwh: 31 }
      }
    ]);
    await h.provider.catchUpEvents();
    expect(h.deviceRepo.getDeviceById(deviceId)!.onlineStatus).toBe('offline');

    // 4. Plug back in -> reprobe succeeds (getswitch advances lastbeattime_utc, isfailnode=0)
    gw.setFailNode(0);
    gw.setGetSwitchAdvancesBeat(true);
    gw.setWattRaw(550); // 55.0 W
    await h.provider.checkPlugInLiveness(nowMs + 7_300_500);

    dev = h.deviceRepo.getDeviceById(deviceId)!;
    expect(dev.onlineStatus).toBe('online');
    expect(JSON.parse(dev.rawMetaJson).isFailNode).toBe(false);
    expect(h.queryService.getEnergyReport({ period: 'today' }).totalLiveWatt).toBe(55);
    expect(h.queryService.getAlerts().some((a) => a.type === 'fail_node' && a.deviceId === deviceId)).toBe(false);

    // 5. Go offline again, then verify fresh passive TCP event clears BOTH onlineStatus and isFailNode alert
    gw.setFailNode(1);
    gw.setGetSwitchAdvancesBeat(false);
    await h.provider.checkPlugInLiveness(nowMs + 15_000_000);
    expect(h.deviceRepo.getDeviceById(deviceId)!.onlineStatus).toBe('offline');
    expect(h.queryService.getAlerts().some((a) => a.type === 'fail_node' && a.deviceId === deviceId)).toBe(true);

    const tcpPort = Number((h.provider.getHealth().details.channelA as Record<string, unknown>).listenPort);
    const futureSec = Math.floor(Date.now() / 1000) + 5;
    await sendTcpPacket(tcpPort, {
      mac: '18:CC:23:00:4A:B4',
      eventLog: [
        {
          uid: 260,
          channelID: 0,
          eventCode: 4804,
          dataUnit: 5,
          sequence: 2001,
          timeStamp: futureSec,
          basicValue: 255,
          meter: { watt: 620, voltage: 11800, current: 520, pf: 99, kwh: 32 }
        }
      ]
    });
    await new Promise((r) => setTimeout(r, 80));

    dev = h.deviceRepo.getDeviceById(deviceId)!;
    expect(dev.onlineStatus).toBe('online');
    expect(JSON.parse(dev.rawMetaJson).isFailNode).toBe(false);
    expect(h.queryService.getEnergyReport({ period: 'today' }).totalLiveWatt).toBe(62);
    expect(h.queryService.getAlerts().some((a) => a.type === 'fail_node' && a.deviceId === deviceId)).toBe(false);
  });

  it('self-heals polluted last_seen_at in SQLite when syncing an offline PAN15 snapshot', async () => {
    const nowMs = Date.now();
    const trueLastBeatSec = Math.floor(nowMs / 1000) - 10_800; // 3 hours ago
    const pollutedLastSeenMs = nowMs - 60_000; // artificially inflated 1 min ago

    const gw = await startMockPan15Gateway({
      failNode: 1,
      lastBeatUtc: trueLastBeatSec,
      wattRaw: 400,
      kwhRaw: 31,
      basicValue: 255
    });
    cleanups.push(() => gw.close());

    const h = createTestHarness(gw.port);
    cleanups.push(() => h.provider.dispose());
    cleanups.push(async () => h.db.close());

    const deviceId = 'philio:18CC23004AB4:260';
    h.deviceRepo.upsertDeviceSnapshot({
      deviceId,
      homeId: 'home-main',
      provider: 'philio',
      externalId: '18CC23004AB4:260',
      productCode: '01010128',
      modelName: 'Philio PAN15 Smart Energy Plug-in Switch',
      powerSource: 'ac',
      batteryLevel: null,
      lowBattery: false,
      onlineStatus: 'offline',
      lastSeenAt: pollutedLastSeenMs,
      rawMetaJson: JSON.stringify({ isFailNode: true }),
      channels: []
    });
    expect(h.deviceRepo.getDeviceById(deviceId)!.lastSeenAt).toBe(pollutedLastSeenMs);

    await h.provider.start();

    const healed = h.deviceRepo.getDeviceById(deviceId)!;
    expect(healed.onlineStatus).toBe('offline');
    expect(healed.lastSeenAt).toBe(trueLastBeatSec * 1000);
  });
});
