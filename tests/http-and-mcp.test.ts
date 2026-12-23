import http from 'node:http';
import net from 'node:net';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApplication, type ApplicationInstance } from '../src/app.js';
import { loadCoreConfig } from '../src/config/config.js';
import { hashPassword } from '../src/http/auth.js';
import { loadPhilioConfig } from '../src/providers/philio/config.js';
import { PhilioProvider } from '../src/providers/philio/philio-provider.js';
import { EnergyTotalizer } from '../src/services/energy-totalizer.js';
import { IngestionService } from '../src/services/ingestion-service.js';
import { createLogger, type Logger } from '../src/shared/logger.js';
import { DeviceRepository } from '../src/storage/device-repo.js';
import { EnergyRepository } from '../src/storage/energy-repo.js';
import { EventRepository } from '../src/storage/event-repo.js';
import { createSqliteDatabase } from '../src/storage/sqlite.js';

interface MockGatewayHandle {
  port: number;
  sdkCommands: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

async function startMockPhilioGateway(): Promise<MockGatewayHandle> {
  const sdkCommands: Array<Record<string, unknown>> = [];
  let switchVal = 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');

    if (url.pathname === '/sdk.cgi' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const form = new URLSearchParams(bodyStr);
      const parsed = JSON.parse(form.get('json') || '{}') as {
        control: Record<string, unknown>;
      };
      const ctrl = parsed.control;
      sdkCommands.push(ctrl);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (ctrl.cmd === 'getinterface') {
        res.end(
          JSON.stringify({
            control: { cmd: 'getinterface', respcode: 100, respmsg: 'OK', uid: 0 },
            iface: [{ uid: 256, protocol: 1, version: '7.0.9', panid: 'C42312DC', isrfbusy: 0 }],
            hw: { mac: '18:CC:23:00:17:C4', model: 'PSC03', version: 'v1', revision: '346' }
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
                uid: 260,
                code: '01010128',
                battery: 255,
                rssi: 65,
                channel: [
                  {
                    chid: 0,
                    functype: 22,
                    ctrltype: 23,
                    basicvalue: switchVal,
                    meter: { watt: 320, voltage: 11000, current: 290, pf: 9900, kwh: 150 }
                  }
                ]
              }
            ]
          })
        );
        return;
      }

      if (ctrl.cmd === 'switch') {
        switchVal = Number(ctrl.val ?? 0);
        res.end(
          JSON.stringify({
            control: { cmd: 'switch', respcode: 100, respmsg: 'OK', uid: ctrl.uid }
          })
        );
        return;
      }

      res.end(
        JSON.stringify({
          control: { cmd: ctrl.cmd, respcode: 100, respmsg: 'OK', uid: ctrl.uid }
        })
      );
      return;
    }

    if (url.pathname === '/network.cgi') {
      const q = url.search.slice(1);
      if (q.startsWith('jsongetall')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            rooms: [{ title: '客廳', targets: [{ dev: 260, ch: 0, if: 256 }] }],
            targetNames: { '256.260.0': '電視插座' },
            scenes: [
              {
                aid: 1,
                title: '回家模式',
                comps: [{ target: { ch: 0, dev: 260, if: 256, target_id: 0 }, value: 255 }]
              }
            ],
            macros: [
              {
                aid: 2,
                title: '移動開燈',
                enabled: 1,
                duration: 0,
                duration_type: 0,
                trigger_timeout: 0,
                triggers: [
                  {
                    dataunit: 0,
                    duration: 0,
                    op: '==',
                    target: { ch: 14, dev: 265, if: 256 },
                    threshold: 1
                  }
                ],
                scene: '回家模式'
              }
            ],
            schedules: [
              {
                aid: 3,
                enabled: 1,
                start_hour: 5,
                start_minute: 10,
                end_hour: -1,
                end_minute: -1,
                repeat_type: 0,
                title: '每天早上五點開啟',
                weekdays: 127,
                macro: {
                  duration: 0,
                  duration_type: 0,
                  enabled: 0,
                  trigger_timeout: 0,
                  scene: {
                    ID: 0,
                    title: '',
                    comps: [{ target: { ch: 0, dev: 260, if: 256, target_id: 0 }, value: 255 }]
                  }
                }
              }
            ]
          })
        );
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
    sdkCommands,
    close: () => new Promise<void>((r) => server.close(() => r()))
  };
}

function parseSseJson(text: string): unknown {
  // Handle either plain JSON or SSE "event: message\ndata: {...}\n\n"
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return JSON.parse(trimmed);
  }
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim());
  const last = dataLines[dataLines.length - 1];
  return last ? JSON.parse(last) : null;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('End-to-End HTTP Dashboard, SSE, and Streamable HTTP MCP', () => {
  it('verifies Scheme B dashboard auth, SSE live stream, and role-enforced MCP sessions', async () => {
    const gw = await startMockPhilioGateway();
    cleanups.push(() => gw.close());

    const passHash = hashPassword('hunter2');
    const coreConfig = loadCoreConfig({
      HTTP_HOST: '127.0.0.1',
      HTTP_PORT: '0',
      DB_PATH: ':memory:',
      LOG_DIR: '',
      LOG_LEVEL: 'error',
      MCP_TOKENS:
        'gemini_ro:readonly:tok-ro-111;desktop_ctrl:control:tok-ctrl-222;ops_admin:admin:tok-admin-333',
      DASHBOARD_ADMIN_PASS_HASH: passHash,
      DASHBOARD_COOKIE_SECRET: 'test-cookie-secret-at-least-32-chars-long'
    });

    const philioConfig = loadPhilioConfig({
      PHILIO_ENABLED: 'true',
      PHILIO_HOME_ID: 'home-main',
      PHILIO_GATEWAY_HOST: '127.0.0.1',
      PHILIO_GATEWAY_PORT: String(gw.port),
      PHILIO_GATEWAY_USER: 'admin',
      PHILIO_GATEWAY_PASS: '888888',
      PHILIO_TCP_HOST: '127.0.0.1',
      PHILIO_TCP_PORT: '0',
      PHILIO_SYNC_INTERVAL_MS: '0'
    });

    const baseLogger = createLogger({ level: 'error', writeToStdout: false });
    const infoLogs: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
    const logger: Logger = {
      debug: (m, meta) => baseLogger.debug(m, meta),
      info: (m, meta) => {
        infoLogs.push({ msg: m, meta });
        baseLogger.info(m, meta);
      },
      warn: (m, meta) => baseLogger.warn(m, meta),
      error: (m, meta) => baseLogger.error(m, meta),
      flush: () => baseLogger.flush(),
      close: () => baseLogger.close()
    };
    const app: ApplicationInstance = createApplication({
      coreConfig,
      philioConfig,
      publicDir: resolve(process.cwd(), 'web'),
      logger,
      enableAutoRetentionTimer: false
    });
    cleanups.push(() => app.stop());

    const { httpPort } = await app.start();
    const baseUrl = `http://127.0.0.1:${httpPort}`;

    // 1. Static dashboard & unauthenticated read APIs work (Scheme B)
    const htmlRes = await fetch(`${baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    const htmlText = await htmlRes.text();
    expect(htmlText).toContain('IoT Hub');
    expect(htmlText).toContain('/favicon.svg');
    expect(htmlText).toContain('id="appVersion"');

    const favSvg = await fetch(`${baseUrl}/favicon.svg`);
    expect(favSvg.status).toBe(200);
    expect(favSvg.headers.get('content-type')).toContain('image/svg+xml');
    const svgText = await favSvg.text();
    expect(svgText).toContain('#1d3d5e');
    expect(svgText).toContain('#b8d0ed');
    expect(svgText).toContain('#9d8c56');

    const favIco = await fetch(`${baseUrl}/favicon.ico`);
    expect(favIco.status).toBe(200);
    expect(favIco.headers.get('content-type')).toContain('image/x-icon');
    expect((await favIco.arrayBuffer()).byteLength).toBeGreaterThan(100);

    const favPng = await fetch(`${baseUrl}/apple-touch-icon.png`);
    expect(favPng.status).toBe(200);
    expect(favPng.headers.get('content-type')).toContain('image/png');
    const pngBytes = new Uint8Array(await favPng.arrayBuffer());
    expect(Array.from(pngBytes.slice(0, 4))).toEqual([137, 80, 78, 71]);

    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as {
      version?: string;
      buildInfo?: { version: string; semver: string; buildDate: string; buildSeq: number };
    };
    expect(healthBody.version).toMatch(/^v\d+\.\d+\.\d+\+(\d{8}\.\d{2}|dev)$/);
    expect(healthBody.buildInfo?.version).toBe(healthBody.version);
    expect(loadCoreConfig({}).httpPort).toBe(7000);

    const aggSeriesRes = await fetch(`${baseUrl}/api/energy/series?hours=24`);
    expect(aggSeriesRes.status).toBe(200);
    const aggSeriesBody = (await aggSeriesRes.json()) as {
      series: Array<{ deviceId: string; channelId: string; watt: number | null }>;
    };
    expect(aggSeriesBody.series.length).toBeGreaterThanOrEqual(1);
    expect(aggSeriesBody.series[0]!.deviceId).toBe('__all__');
    expect(aggSeriesBody.series[0]!.channelId).toBe('all');
    expect(aggSeriesBody.series[0]!.watt).toBe(32);

    const devRes = await fetch(`${baseUrl}/api/devices`);
    expect(devRes.status).toBe(200);
    const devBody = (await devRes.json()) as {
      devices: Array<{ deviceId: string; alias: string; room: string }>;
    };
    expect(devBody.devices).toHaveLength(1);
    expect(devBody.devices[0]!.alias).toBe('電視插座');
    expect(devBody.devices[0]!.room).toBe('客廳');
    const deviceId = devBody.devices[0]!.deviceId;

    // 1b. GET /api/routines returns scenes, macros, and schedules enriched with local alias/room
    const routinesRes = await fetch(`${baseUrl}/api/routines`);
    expect(routinesRes.status).toBe(200);
    const routinesBody = (await routinesRes.json()) as {
      counts: { total: number; scene: number; macro: number; schedule: number };
      routines: Array<{
        kind: string;
        title: string;
        enabled: boolean | null;
        schedule?: { startTime: string; endTime: string | null; weekdaysLabel: string };
        actions: Array<{ deviceAlias: string | null; deviceRoom: string | null; actionText: string }>;
      }>;
    };
    expect(routinesBody.counts).toEqual({ total: 3, scene: 1, macro: 1, schedule: 1 });
    const morningSched = routinesBody.routines.find((r) => r.title === '每天早上五點開啟')!;
    expect(morningSched.kind).toBe('schedule');
    expect(morningSched.enabled).toBe(true);
    expect(morningSched.schedule).toMatchObject({
      startTime: '05:10',
      endTime: null,
      weekdaysLabel: '每天'
    });
    expect(morningSched.actions[0]).toMatchObject({
      deviceAlias: '電視插座',
      deviceRoom: '客廳',
      actionText: 'on'
    });

    const filteredSchedRes = await fetch(`${baseUrl}/api/routines?kind=schedule&enabled=true&q=五點`);
    expect(filteredSchedRes.status).toBe(200);
    const filteredSchedBody = (await filteredSchedRes.json()) as {
      routines: Array<{ title: string }>;
    };
    expect(filteredSchedBody.routines).toHaveLength(1);
    expect(filteredSchedBody.routines[0]!.title).toBe('每天早上五點開啟');

    const invalidKindRes = await fetch(`${baseUrl}/api/routines?kind=invalid`);
    expect(invalidKindRes.status).toBe(400);

    // 2. Write endpoints fail with 401 when locked
    const lockedCmd = await fetch(`${baseUrl}/api/devices/${encodeURIComponent(deviceId)}/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'switch', state: 'on' })
    });
    expect(lockedCmd.status).toBe(401);

    // 3. Unlock with password -> receives HttpOnly cookie -> write succeeds
    const wrongUnlock = await fetch(`${baseUrl}/api/auth/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' })
    });
    expect(wrongUnlock.status).toBe(401);

    const unlockRes = await fetch(`${baseUrl}/api/auth/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'hunter2' })
    });
    expect(unlockRes.status).toBe(200);
    const setCookie = unlockRes.headers.get('set-cookie')!;
    expect(setCookie).toContain('iot_dash_session=');
    expect(setCookie).toContain('HttpOnly');
    const cookieHeader = setCookie.split(';')[0]!;

    const unlockedCmd = await fetch(
      `${baseUrl}/api/devices/${encodeURIComponent(deviceId)}/command`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
        body: JSON.stringify({ action: 'switch', state: 'on' })
      }
    );
    expect(unlockedCmd.status).toBe(200);
    const cmdJson = (await unlockedCmd.json()) as {
      deviceId: string;
      device?: { channels: Array<{ stateText: string; basicValue: number | null }> };
    };
    expect(cmdJson.device?.channels[0]?.stateText).toBe('on');
    expect(cmdJson.device?.channels[0]?.basicValue).toBe(255);
    expect(gw.sdkCommands.some((c) => c.cmd === 'switch' && c.val === 255)).toBe(true);

    // Lock clears cookie
    const lockRes = await fetch(`${baseUrl}/api/auth/lock`, { method: 'POST' });
    expect(lockRes.status).toBe(200);

    // 4. SSE live stream receives TCP-pushed Philio event
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events/stream`, { signal: sseAbort.signal });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    // Read initial connected event
    const firstChunk = await reader.read();
    expect(decoder.decode(firstChunk.value)).toContain('event: connected');

    // Push event over TCP receiver
    const philioHealth = app.providerRegistry.get('philio')!.getHealth();
    const tcpPort = (philioHealth.details.tcp as { port: number }).port;
    await new Promise<void>((resolveTcp, rejectTcp) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: tcpPort }, () => {
        sock.write(
          `${JSON.stringify({
            mac: '18:CC:23:00:17:C4',
            eventLog: [
              {
                uid: 260,
                channelID: 0,
                eventCode: 4804,
                meter: { watt: 555, kwh: 200 },
                sequence: 42,
                timeStamp: Math.floor(Date.now() / 1000)
              }
            ]
          })}\n`
        );
        sock.end();
        resolveTcp();
      });
      sock.on('error', rejectTcp);
    });

    let sseBuffer = '';
    for (let i = 0; i < 6; i++) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value);
      if (sseBuffer.includes('event: event') && sseBuffer.includes('55.5 W')) break;
    }
    sseAbort.abort();
    expect(sseBuffer).toContain('event: event');
    expect(sseBuffer).toContain('55.5 W');

    // 5. MCP Streamable HTTP: unauthorized rejected
    const unauthMcp = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })
    });
    expect(unauthMcp.status).toBe(401);

    const mcpPost = async (
      token: string,
      sessionId: string | undefined,
      payload: Record<string, unknown>
    ) => {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      };
      if (sessionId) headers['mcp-session-id'] = sessionId;
      const res = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload)
      });
      const text = await res.text();
      return {
        status: res.status,
        sessionId: res.headers.get('mcp-session-id') ?? undefined,
        body: text ? (parseSseJson(text) as Record<string, unknown>) : null
      };
    };

    const initSession = async (token: string) => {
      const init = await mcpPost(token, undefined, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'vitest-client', version: '1.0.0' }
        }
      });
      expect(init.status).toBe(200);
      expect(init.sessionId).toBeTruthy();
      await mcpPost(token, init.sessionId, {
        jsonrpc: '2.0',
        method: 'notifications/initialized'
      });
      return init.sessionId!;
    };

    // readonly token: list_devices succeeds, control_switch denied
    const roSession = await initSession('tok-ro-111');
    const roList = await mcpPost('tok-ro-111', roSession, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'list_devices', arguments: {} }
    });
    expect(roList.status).toBe(200);
    expect(JSON.stringify(roList.body)).toContain('電視插座');

    const roDenied = await mcpPost('tok-ro-111', roSession, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'control_switch',
        arguments: { device_query: '電視插座', state: 'off' }
      }
    });
    expect(roDenied.status).toBe(200);
    expect((roDenied.body?.result as { isError?: boolean })?.isError).toBe(true);
    expect(JSON.stringify(roDenied.body)).toContain('Forbidden');

    // Cross-token session hijacking blocked with 403
    const hijack = await mcpPost('tok-ctrl-222', roSession, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'list_devices', arguments: {} }
    });
    expect(hijack.status).toBe(403);

    // control token: control_switch succeeds, set_device_config denied
    const ctrlSession = await initSession('tok-ctrl-222');
    const ctrlSwitch = await mcpPost('tok-ctrl-222', ctrlSession, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'control_switch',
        arguments: { device_query: '電視插座', state: 'off' }
      }
    });
    expect(ctrlSwitch.status).toBe(200);
    expect((ctrlSwitch.body?.result as { isError?: boolean })?.isError).not.toBe(true);
    expect(gw.sdkCommands.some((c) => c.cmd === 'switch' && c.val === 0)).toBe(true);

    const ctrlAdminDenied = await mcpPost('tok-ctrl-222', ctrlSession, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'set_device_config',
        arguments: { device_query: '電視插座', param_key: '1', value: '1', size: 1 }
      }
    });
    expect((ctrlAdminDenied.body?.result as { isError?: boolean })?.isError).toBe(true);

    // admin token: set_device_config succeeds
    const adminSession = await initSession('tok-admin-333');
    const adminCfg = await mcpPost('tok-admin-333', adminSession, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'set_device_config',
        arguments: { device_query: '電視插座', param_key: '2', value: '10', size: 1 }
      }
    });
    expect(adminCfg.status).toBe(200);
    expect((adminCfg.body?.result as { isError?: boolean })?.isError).not.toBe(true);
    expect(gw.sdkCommands.some((c) => c.cmd === 'setconfig')).toBe(true);

    // Verify audit logs recorded MCP client names
    const auditRes = await fetch(`${baseUrl}/api/audit`);
    const auditBody = (await auditRes.json()) as {
      auditLogs: Array<{ actorName: string; command: string; resultStatus: string }>;
    };
    expect(auditBody.auditLogs.some((a) => a.actorName === 'desktop_ctrl' && a.command === 'switch')).toBe(true);
    expect(auditBody.auditLogs.some((a) => a.actorName === 'ops_admin' && a.command === 'set_config')).toBe(true);

    // Verify iot://summary/overview includes full switches array (even when off) alongside activeSwitches
    const overviewRes = await mcpPost('tok-ro-111', roSession, {
      jsonrpc: '2.0',
      id: 8,
      method: 'resources/read',
      params: { uri: 'iot://summary/overview' }
    });
    expect(overviewRes.status).toBe(200);
    const overviewContents = (
      overviewRes.body?.result as { contents?: Array<{ text: string }> }
    )?.contents;
    const overviewJson = JSON.parse(overviewContents?.[0]?.text ?? '{}') as {
      activeSwitches: unknown[];
      switches: Array<{ name: string; state: string; capability: string }>;
    };
    expect(overviewJson.activeSwitches).toHaveLength(0);
    expect(overviewJson.switches).toHaveLength(1);
    expect(overviewJson.switches[0]).toMatchObject({
      name: '電視插座',
      capability: 'switch',
      state: 'off'
    });

    // Verify readonly MCP list_routines tool and iot://routines resource
    const roRoutinesTool = await mcpPost('tok-ro-111', roSession, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'list_routines', arguments: { kind: 'schedule' } }
    });
    expect(roRoutinesTool.status).toBe(200);
    expect((roRoutinesTool.body?.result as { isError?: boolean })?.isError).not.toBe(true);
    const roRoutinesText = (
      roRoutinesTool.body?.result as { content?: Array<{ text: string }> }
    )?.content?.[0]?.text ?? '{}';
    const roRoutinesJson = JSON.parse(roRoutinesText) as {
      count: number;
      routines: Array<{ title: string; actions: Array<{ deviceAlias: string | null }> }>;
    };
    expect(roRoutinesJson.count).toBe(1);
    expect(roRoutinesJson.routines[0]!.title).toBe('每天早上五點開啟');
    expect(roRoutinesJson.routines[0]!.actions[0]!.deviceAlias).toBe('電視插座');

    const routinesResource = await mcpPost('tok-ro-111', roSession, {
      jsonrpc: '2.0',
      id: 10,
      method: 'resources/read',
      params: { uri: 'iot://routines' }
    });
    expect(routinesResource.status).toBe(200);
    const routinesResText = (
      routinesResource.body?.result as { contents?: Array<{ text: string }> }
    )?.contents?.[0]?.text ?? '{}';
    const routinesResJson = JSON.parse(routinesResText) as { count: number };
    expect(routinesResJson.count).toBe(3);

    // Push TCP macroEventLog packet -> lands in /api/events without creating a ghost device
    await new Promise<void>((resolveTcp, rejectTcp) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: tcpPort }, () => {
        sock.write(
          `${JSON.stringify({
            mac: '18:CC:23:00:17:C4',
            macroEventLog: [
              {
                name: '每天早上五點開啟',
                scene: '',
                sequence: 99,
                timeStamp: Math.floor(Date.now() / 1000)
              }
            ]
          })}\n`
        );
        sock.end();
        resolveTcp();
      });
      sock.on('error', rejectTcp);
    });
    await new Promise((r) => setTimeout(r, 80));

    const macroEventsRes = await fetch(`${baseUrl}/api/events?event_code=macro_triggered`);
    expect(macroEventsRes.status).toBe(200);
    const macroEventsBody = (await macroEventsRes.json()) as {
      events: Array<{ eventCode: string; capability: string; summary: string }>;
    };
    expect(macroEventsBody.events).toHaveLength(1);
    expect(macroEventsBody.events[0]!.capability).toBe('system');
    expect(macroEventsBody.events[0]!.summary).toContain('每天早上五點開啟');

    const devsAfterMacro = (await (await fetch(`${baseUrl}/api/devices`)).json()) as {
      devices: unknown[];
    };
    expect(devsAfterMacro.devices).toHaveLength(1);

    // Verify structured MCP tools/call info logs
    const mcpToolLogs = infoLogs.filter((l) => l.msg === 'MCP tool call');
    expect(
      mcpToolLogs.some(
        (l) =>
          l.meta?.actor === 'gemini_ro' &&
          l.meta?.tool === 'list_devices' &&
          l.meta?.status === 'ok' &&
          typeof l.meta?.durationMs === 'number'
      )
    ).toBe(true);
    expect(
      mcpToolLogs.some(
        (l) =>
          l.meta?.actor === 'desktop_ctrl' &&
          l.meta?.tool === 'control_switch' &&
          l.meta?.status === 'ok' &&
          l.meta?.respCode === 100 &&
          l.meta?.deviceId === deviceId
      )
    ).toBe(true);
    expect(
      mcpToolLogs.some(
        (l) =>
          l.meta?.actor === 'gemini_ro' &&
          l.meta?.tool === 'control_switch' &&
          l.meta?.status === 'error'
      )
    ).toBe(true);
    // Normal device whose getdevice reflects switch immediately must NOT trigger extra getswitch
    expect(gw.sdkCommands.some((c) => c.cmd === 'getswitch')).toBe(false);
  });

  interface Pan15Harness {
    sdkCommands: Array<Record<string, unknown>>;
    provider: PhilioProvider;
    ingestion: IngestionService;
    deviceRepo: DeviceRepository;
    energyRepo: EnergyRepository;
    setActualMeter(meter: { kwh?: number; watt?: number }): void;
  }

  async function setupPan15Harness(): Promise<Pan15Harness> {
    const sdkCommands: Array<Record<string, unknown>> = [];
    let cachedBasicVal = 0; // Stale gateway cache until getswitch is called
    let actualPlugVal = 0;
    let cachedKwh = 228;
    let cachedWatt = 400;
    let actualKwh = 228;
    let actualWatt = 400;

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname === '/sdk.cgi' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const ctrl = (JSON.parse(form.get('json') || '{}') as { control: Record<string, unknown> })
          .control;
        sdkCommands.push(ctrl);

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
        if (ctrl.cmd === 'switch') {
          actualPlugVal = Number(ctrl.val ?? 0);
          // Simulate PAN15: Gateway does NOT update cachedBasicVal until getswitch is called!
          res.end(
            JSON.stringify({
              control: { cmd: 'switch', respcode: 100, respmsg: 'OK', uid: ctrl.uid }
            })
          );
          return;
        }
        if (ctrl.cmd === 'getswitch') {
          cachedBasicVal = actualPlugVal;
          res.end(
            JSON.stringify({
              control: { cmd: 'getswitch', respcode: 100, respmsg: 'OK', uid: ctrl.uid }
            })
          );
          return;
        }
        if (ctrl.cmd === 'getmeter') {
          if (Number(ctrl.val) === 0) cachedKwh = actualKwh;
          if (Number(ctrl.val) === 2) cachedWatt = actualWatt;
          res.end(
            JSON.stringify({
              control: { cmd: 'getmeter', respcode: 100, respmsg: 'OK', uid: ctrl.uid }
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
                  uid: 260,
                  code: '01010128',
                  battery: 255,
                  channel: [
                    {
                      chid: 0,
                      functype: 22,
                      ctrltype: 23,
                      basicvalue: cachedBasicVal,
                      meter: { watt: cachedWatt, voltage: 11700, current: 340, pf: 99, kwh: cachedKwh }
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
          res.end(JSON.stringify({ rooms: [], targetNames: { '256.260.0': '外接插座' }, scenes: [] }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('OK<br>done');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const gwPort = (server.address() as net.AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));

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
    const ingestion = new IngestionService({ deviceRepo, eventRepo, energyTotalizer, logger });

    deviceRepo.upsertHome({
      homeId: 'home-main',
      name: 'Main',
      provider: 'philio',
      timezone: 'Asia/Taipei',
      createdAt: Date.now()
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
      postSwitchRefreshDelayMs: 5
    });
    provider.setEventSink(ingestion);
    cleanups.push(() => provider.dispose());

    await provider.start();

    return {
      sdkCommands,
      provider,
      ingestion,
      deviceRepo,
      energyRepo,
      setActualMeter(meter) {
        if (meter.kwh !== undefined) actualKwh = meter.kwh;
        if (meter.watt !== undefined) actualWatt = meter.watt;
      }
    };
  }

  it('auto-polls getswitch when Gateway getdevice cache remains stale after control_switch (PAN15 bug)', async () => {
    const { sdkCommands, provider, ingestion, deviceRepo } = await setupPan15Harness();
    const device = deviceRepo.getDeviceById('philio:18CC23004AB4:260')!;
    expect(device.channels[0]?.basicValue).toBe(0);

    const res = await provider.executeCommand({
      kind: 'switch',
      device: {
        deviceId: device.deviceId,
        homeId: device.homeId,
        provider: device.provider,
        externalId: device.externalId,
        powerSource: device.powerSource
      },
      channelId: '0',
      state: 'on'
    });

    expect(res.status).toBe('ok');
    expect(res.respCode).toBe(100);
    expect(sdkCommands.some((c) => c.cmd === 'getswitch' && c.uid === 260)).toBe(true);
    expect(res.updatedSnapshot?.channels[0]?.basicValue).toBe(255);
    expect(res.updatedSnapshot?.channels[0]?.stateText).toBe('on');

    if (res.updatedSnapshot) {
      ingestion.ingestSnapshot(res.updatedSnapshot);
    }
    expect(deviceRepo.getDeviceById(device.deviceId)?.channels[0]?.basicValue).toBe(255);
    expect(deviceRepo.getDeviceById(device.deviceId)?.channels[0]?.stateText).toBe('on');
  });

  it('queries both getmeter val=0 (kWh) and val=2 (Watt) during refresh_state for AC metering devices', async () => {
    const { sdkCommands, provider, ingestion, deviceRepo, energyRepo, setActualMeter } =
      await setupPan15Harness();
    const device = deviceRepo.getDeviceById('philio:18CC23004AB4:260')!;

    // Hardware consumed +1.50 kWh and is now drawing 843.0 W, while Gateway cache is still stale at 2.28 kWh / 40.0 W
    setActualMeter({ kwh: 378, watt: 8430 });

    const res = await provider.executeCommand({
      kind: 'refresh_state',
      device: {
        deviceId: device.deviceId,
        homeId: device.homeId,
        provider: device.provider,
        externalId: device.externalId,
        powerSource: device.powerSource
      },
      channelId: '0'
    });

    expect(res.status).toBe('ok');
    expect(res.respCode).toBe(100);
    expect(sdkCommands.some((c) => c.cmd === 'getmeter' && c.uid === 260 && c.val === 0)).toBe(true);
    expect(sdkCommands.some((c) => c.cmd === 'getmeter' && c.uid === 260 && c.val === 2)).toBe(true);
    expect(res.updatedSnapshot?.channels[0]?.meter?.kwh).toBe(3.78);
    expect(res.updatedSnapshot?.channels[0]?.meter?.watt).toBe(843);

    if (res.updatedSnapshot) {
      ingestion.ingestSnapshot(res.updatedSnapshot);
    }
    const summary = energyRepo.getSummaryByRange({
      fromMs: Date.now() - 60_000,
      toMs: Date.now() + 60_000,
      deviceId: device.deviceId
    });
    expect(summary[0]?.periodKwh).toBe(1.5);
    expect(summary[0]?.latestWatt).toBe(843);
    expect(summary[0]?.lifetimeKwh).toBe(3.78);
  });
});
