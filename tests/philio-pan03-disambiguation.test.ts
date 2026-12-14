import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { loadPhilioConfig } from '../src/providers/philio/config.js';
import { PhilioProvider } from '../src/providers/philio/philio-provider.js';
import { EnergyTotalizer } from '../src/services/energy-totalizer.js';
import { IngestionService } from '../src/services/ingestion-service.js';
import { createLogger } from '../src/shared/logger.js';
import { DeviceRepository } from '../src/storage/device-repo.js';
import { EnergyRepository } from '../src/storage/energy-repo.js';
import { EventRepository } from '../src/storage/event-repo.js';
import { createSqliteDatabase } from '../src/storage/sqlite.js';

interface MockPan03Gateway {
  port: number;
  sdkCalls: Array<{ cmd: string; uid?: number; val?: number }>;
  setTrueKwh(rawKwh: number): void;
  setTrueWatt(rawWatt: number): void;
  setHistoricalEvents(events: Array<Record<string, unknown>>): void;
  close(): Promise<void>;
}

async function startMockPan03Gateway(): Promise<MockPan03Gateway> {
  const sdkCalls: Array<{ cmd: string; uid?: number; val?: number }> = [];
  let trueKwhRaw = 2305; // 23.05 kWh
  let trueWattRaw = 30;  // 0.30 W
  let nextKwhField = 40; // gateway initially corrupted with 0.40 W
  let historicalEvents: Array<Record<string, unknown>> = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');

    if (url.pathname === '/sdk.cgi' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const parsed = JSON.parse(form.get('json') || '{}') as {
        control: { cmd: string; uid?: number; val?: number };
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

      if (ctrl.cmd === 'getmeter' && ctrl.uid === 264) {
        nextKwhField = ctrl.val === 0 ? trueKwhRaw : trueWattRaw;
        res.end(
          JSON.stringify({
            control: { cmd: 'getmeter', respcode: 100, respmsg: 'OK', uid: 264 }
          })
        );
        return;
      }

      if (ctrl.cmd === 'getdevice') {
        res.end(
          JSON.stringify({
            control: { cmd: 'getdevice', respcode: 100, respmsg: 'OK', uid: ctrl.uid },
            device: [
              {
                uid: 264,
                code: '0101010F',
                battery: 255,
                rssi: -58,
                channel: [
                  {
                    chid: 0,
                    functype: 22,
                    ctrltype: 23,
                    basicvalue: 255,
                    sensorunit: 9,
                    meter: {
                      current: 0,
                      kwh: nextKwhField,
                      pf: 44494,
                      voltage: 0,
                      watt: 1
                    }
                  }
                ]
              }
            ]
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
            rooms: [{ title: '5F', targets: [{ dev: 264, ch: 0, if: 256 }] }],
            targetNames: { '256.264.0': '客廳牆壁內插座' },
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
      if (q === 'getsocketaddr') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('127.0.0.1<br>getsocketaddr done');
        return;
      }
      if (q === 'getsocketport') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('9613<br>getsocketport done');
        return;
      }
      if (q === 'getsocketsec') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('0<br>getsocketsec done');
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
    setTrueKwh(v: number) {
      trueKwhRaw = v;
    },
    setTrueWatt(v: number) {
      trueWattRaw = v;
    },
    setHistoricalEvents(events: Array<Record<string, unknown>>) {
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

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('Philio PAN03 event-driven disambiguation & Channel A/B health', () => {
  it('calibrates baseline once on startup, disambiguates W vs kWh passively/on-demand, and reports Channel A/B status', async () => {
    const gw = await startMockPan03Gateway();
    cleanups.push(() => gw.close());

    const logger = createLogger({ level: 'error', writeToStdout: false });
    const db = createSqliteDatabase({
      dbPath: ':memory:',
      retentionDays: 30,
      logger,
      enableAutoRetentionTimer: false
    });
    cleanups.push(async () => db.close());

    const deviceRepo = new DeviceRepository(db);
    const eventRepo = new EventRepository(db);
    const energyRepo = new EnergyRepository(db);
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

    const config = loadPhilioConfig({
      PHILIO_ENABLED: 'true',
      PHILIO_HOME_ID: 'home-main',
      PHILIO_GATEWAY_HOST: '127.0.0.1',
      PHILIO_GATEWAY_PORT: String(gw.port),
      PHILIO_GATEWAY_USER: 'admin',
      PHILIO_GATEWAY_PASS: 'pass',
      PHILIO_TCP_HOST: '127.0.0.1',
      PHILIO_TCP_PORT: '0',
      PHILIO_SYNC_INTERVAL_MS: '0'
    });

    const provider = new PhilioProvider({
      config,
      logger,
      corruptedMeterPollDelayMs: 5,
      corruptedMeterVerifyCooldownMs: 5
    });
    provider.setEventSink(ingestion);
    cleanups.push(() => provider.dispose());

    await provider.start();

    const deviceId = 'philio:18CC23004AB4:264';
    const initialCalls = gw.sdkCalls.filter((c) => c.cmd === 'getmeter');
    expect(initialCalls).toHaveLength(2); // 1x val=0 (kWh), 1x val=2 (W)

    // Baseline check: lifetime 23.05 kWh, today delta 0 kWh, latest watt 0.3 W
    let summary = energyRepo.getSummaryByRange({
      fromMs: now - 60_000,
      toMs: now + 3_600_000,
      deviceId
    });
    expect(summary).toHaveLength(1);
    expect(summary[0]!.lifetimeKwh).toBe(23.05);
    expect(summary[0]!.periodKwh).toBe(0);
    expect(summary[0]!.latestWatt).toBe(0.3);

    // Channel A & B health metadata
    const health = provider.getHealth();
    const channelA = health.details.channelA as Record<string, unknown>;
    const channelB = health.details.channelB as Record<string, unknown>;
    expect(channelA.listening).toBe(true);
    expect(channelA.gatewaySocketTarget).toBe('127.0.0.1:9613');
    expect(channelA.gatewaySocketSec).toBe('0');
    expect(channelB.status).toBe('ok');
    expect(channelB.lastCheckAt).toBeTypeOf('number');

    const tcpPort = Number(channelA.listenPort);

    // 1. Pre-calibration historical catchUpEvents must be ignored with 0 extra getmeter calls
    gw.setHistoricalEvents([
      {
        uid: 264,
        channelID: 0,
        eventCode: 4804,
        dataUnit: 9,
        sequence: 1200,
        timeStamp: Math.floor((now - 3_600_000) / 1000),
        meter: { current: 0, kwh: 2305, pf: 44494, voltage: 0, watt: 1 }
      },
      {
        uid: 264,
        channelID: 0,
        eventCode: 4804,
        dataUnit: 9,
        sequence: 1201,
        timeStamp: Math.floor((now - 3_000_000) / 1000),
        meter: { current: 0, kwh: 40, pf: 44494, voltage: 0, watt: 1 }
      }
    ]);
    await provider.catchUpEvents();
    expect(gw.sdkCalls.filter((c) => c.cmd === 'getmeter')).toHaveLength(2);

    // Wait past the initial 5ms suppression window
    await new Promise((r) => setTimeout(r, 20));

    // 2. Passive 4804 with kwh=40 (0.40 < 23.05) -> 0 getmeter calls, updates live watt to 0.4 W
    const tsSec = Math.floor(Date.now() / 1000) + 1;
    await sendTcpPacket(tcpPort, {
      mac: '18:CC:23:00:4A:B4',
      eventLog: [
        {
          uid: 264,
          channelID: 0,
          eventCode: 4804,
          dataUnit: 9,
          sequence: 1311,
          timeStamp: tsSec,
          meter: { current: 0, kwh: 40, pf: 44494, voltage: 0, watt: 1 }
        }
      ]
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(gw.sdkCalls.filter((c) => c.cmd === 'getmeter')).toHaveLength(2);

    summary = energyRepo.getSummaryByRange({
      fromMs: now - 60_000,
      toMs: Date.now() + 60_000,
      deviceId
    });
    expect(summary[0]!.latestWatt).toBe(0.4);
    expect(summary[0]!.periodKwh).toBe(0);

    // 3. Passive 4804 with kwh=2305 (== 23.05) -> 0 getmeter calls, steady kWh
    await sendTcpPacket(tcpPort, {
      mac: '18:CC:23:00:4A:B4',
      eventLog: [
        {
          uid: 264,
          channelID: 0,
          eventCode: 4804,
          dataUnit: 9,
          sequence: 1312,
          timeStamp: tsSec + 1,
          meter: { current: 0, kwh: 2305, pf: 44494, voltage: 0, watt: 1 }
        }
      ]
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(gw.sdkCalls.filter((c) => c.cmd === 'getmeter')).toHaveLength(2);

    // 4. High-power load (1500W hairdryer -> raw kwh=150000 = 1500.00 > 23.05)
    //    Triggers 1 getmeter(val=0), sees true kWh still 2305 -> records 1500 W, 0 kWh delta!
    gw.setTrueKwh(2305);
    await sendTcpPacket(tcpPort, {
      mac: '18:CC:23:00:4A:B4',
      eventLog: [
        {
          uid: 264,
          channelID: 0,
          eventCode: 4804,
          dataUnit: 9,
          sequence: 1313,
          timeStamp: tsSec + 2,
          meter: { current: 0, kwh: 150000, pf: 44494, voltage: 0, watt: 1 }
        }
      ]
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(gw.sdkCalls.filter((c) => c.cmd === 'getmeter')).toHaveLength(3);

    summary = energyRepo.getSummaryByRange({
      fromMs: now - 60_000,
      toMs: Date.now() + 60_000,
      deviceId
    });
    expect(summary[0]!.latestWatt).toBe(1500);
    expect(summary[0]!.periodKwh).toBe(0);
    expect(summary[0]!.resetCount).toBe(0);

    // 5. Real energy accumulation (23.20 kWh -> raw kwh=2320)
    //    Triggers 1 getmeter(val=0), sees true kWh=2320 -> records +0.15 kWh!
    await new Promise((r) => setTimeout(r, 20));
    gw.setTrueKwh(2320);
    await sendTcpPacket(tcpPort, {
      mac: '18:CC:23:00:4A:B4',
      eventLog: [
        {
          uid: 264,
          channelID: 0,
          eventCode: 4804,
          dataUnit: 9,
          sequence: 1314,
          timeStamp: tsSec + 3,
          meter: { current: 0, kwh: 2320, pf: 44494, voltage: 0, watt: 1 }
        }
      ]
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(gw.sdkCalls.filter((c) => c.cmd === 'getmeter')).toHaveLength(4);

    summary = energyRepo.getSummaryByRange({
      fromMs: now - 60_000,
      toMs: Date.now() + 60_000,
      deviceId
    });
    expect(summary[0]!.periodKwh).toBe(0.15);
    expect(summary[0]!.lifetimeKwh).toBe(23.2);
    expect(summary[0]!.resetCount).toBe(0);
  });
});
