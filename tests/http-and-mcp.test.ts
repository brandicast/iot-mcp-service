import http from 'node:http';
import net from 'node:net';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApplication, type ApplicationInstance } from '../src/app.js';
import { loadCoreConfig } from '../src/config/config.js';
import { hashPassword } from '../src/http/auth.js';
import { loadPhilioConfig } from '../src/providers/philio/config.js';
import { createLogger } from '../src/shared/logger.js';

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
            scenes: [{ title: '回家模式' }]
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

    const logger = createLogger({ level: 'error', writeToStdout: false });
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
  });
});
