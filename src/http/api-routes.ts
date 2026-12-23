import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { CoreConfig } from '../config/config.js';
import type { AuthPrincipal, Capability, RoutineKind } from '../domain/models.js';
import type { ProviderRegistry } from '../domain/provider.js';
import type { CommandService } from '../services/command-service.js';
import type { QueryService } from '../services/query-service.js';
import { AppError, AuthError, NotFoundError, ValidationError } from '../shared/errors.js';
import type { Logger } from '../shared/logger.js';
import { toEpochMs } from '../shared/time.js';
import { assertSafeIdentifier } from '../shared/validation.js';
import { loadBuildInfo } from '../shared/version.js';
import type { DeviceRepository } from '../storage/device-repo.js';
import {
  buildClearCookieHeader,
  buildUnlockCookieHeader,
  verifyPassword,
  verifySessionCookie
} from './auth.js';
import type { SseBroker } from './sse.js';

const MAX_JSON_BODY_BYTES = 64 * 1024;

export interface ApiRouterDeps {
  config: CoreConfig;
  queryService: QueryService;
  commandService: CommandService;
  deviceRepo: DeviceRepository;
  providerRegistry: ProviderRegistry;
  sseBroker: SseBroker;
  logger: Logger;
}

const UnlockBodySchema = z.object({
  password: z.string().min(1)
});

const DevicePatchSchema = z.object({
  alias: z.string().max(120).nullable().optional(),
  room: z.string().max(120).nullable().optional(),
  tags: z.array(z.string().max(40)).max(20).optional()
});

const DeviceCommandBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('switch'),
    state: z.enum(['on', 'off']),
    channelId: z.string().optional()
  }),
  z.object({
    action: z.literal('dimmer'),
    level: z.coerce.number().min(0).max(100),
    channelId: z.string().optional()
  }),
  z.object({
    action: z.literal('refresh'),
    channelId: z.string().optional()
  }),
  z.object({
    action: z.literal('set_config'),
    paramKey: z.string().min(1),
    value: z.union([z.string(), z.number()]),
    size: z.coerce.number().int().refine((n) => [1, 2, 4].includes(n), 'size must be 1, 2, or 4')
  })
]);

const TriggerSceneSchema = z.object({
  homeId: z.string().optional(),
  sceneTitle: z.string().min(1)
});

const DASHBOARD_PRINCIPAL: AuthPrincipal = {
  actorType: 'dashboard',
  actorName: 'web_admin',
  role: 'admin',
  tokenId: 'dashboard_cookie'
};

export function createApiRouter(deps: ApiRouterDeps) {
  const buildInfo = loadBuildInfo();

  return async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    const method = (req.method || 'GET').toUpperCase();
    const path = url.pathname;

    if (!path.startsWith('/api/')) {
      return false;
    }

    try {
      // SSE stream
      if (method === 'GET' && path === '/api/events/stream') {
        deps.sseBroker.handleRequest(req, res);
        return true;
      }

      // Health
      if (method === 'GET' && path === '/api/health') {
        const health = deps.queryService.getHealth();
        sendJson(res, 200, {
          ...health,
          version: buildInfo.version,
          buildInfo,
          sseClients: deps.sseBroker.clientCount
        });
        return true;
      }

      // Auth status / unlock / lock
      if (method === 'GET' && path === '/api/auth/status') {
        const unlocked = verifySessionCookie(
          req.headers.cookie,
          deps.config.dashboardCookieSecret
        );
        sendJson(res, 200, {
          unlocked,
          passwordConfigured: Boolean(deps.config.dashboardAdminPassHash)
        });
        return true;
      }

      if (method === 'POST' && path === '/api/auth/unlock') {
        const body = UnlockBodySchema.parse(await readJsonBody(req));
        if (!deps.config.dashboardAdminPassHash) {
          throw new AuthError('Dashboard password hash is not configured on server');
        }
        const ok = verifyPassword(body.password, deps.config.dashboardAdminPassHash);
        if (!ok) {
          throw new AuthError('Invalid dashboard password');
        }
        res.setHeader(
          'Set-Cookie',
          buildUnlockCookieHeader(
            deps.config.dashboardCookieSecret,
            deps.config.dashboardCookieTtlDays
          )
        );
        sendJson(res, 200, { unlocked: true });
        return true;
      }

      if (method === 'POST' && path === '/api/auth/lock') {
        res.setHeader('Set-Cookie', buildClearCookieHeader());
        sendJson(res, 200, { unlocked: false });
        return true;
      }

      // Public read endpoints (LAN Scheme B)
      if (method === 'GET' && path === '/api/homes') {
        sendJson(res, 200, { homes: deps.queryService.listHomes() });
        return true;
      }

      if (method === 'GET' && path === '/api/devices') {
        const homeId = url.searchParams.get('home_id') || undefined;
        const room = url.searchParams.get('room') || undefined;
        const capability = (url.searchParams.get('capability') || undefined) as
          | Capability
          | undefined;
        const lowBatteryOnly = url.searchParams.get('low_battery') === 'true';
        const query = url.searchParams.get('q') || undefined;

        const devices = deps.queryService.listDevices({
          homeId,
          room,
          capability,
          lowBatteryOnly,
          query
        });
        sendJson(res, 200, { devices });
        return true;
      }

      if (method === 'GET' && path === '/api/events') {
        const homeId = url.searchParams.get('home_id') || undefined;
        const deviceId = url.searchParams.get('device_id') || undefined;
        const room = url.searchParams.get('room') || undefined;
        const eventCode = url.searchParams.get('event_code') || undefined;
        const capability = (url.searchParams.get('capability') || undefined) as
          | Capability
          | undefined;
        const fromParam = url.searchParams.get('from');
        const toParam = url.searchParams.get('to');
        const limitParam = url.searchParams.get('limit');

        const events = deps.queryService.queryEvents({
          homeId,
          deviceId,
          room,
          eventCode,
          capability,
          fromMs: fromParam ? toEpochMs(fromParam) : undefined,
          toMs: toParam ? toEpochMs(toParam) : undefined,
          limit: limitParam ? Number(limitParam) : undefined
        });
        sendJson(res, 200, { events });
        return true;
      }

      if (method === 'GET' && path === '/api/energy/summary') {
        const homeId = url.searchParams.get('home_id') || undefined;
        const deviceQuery = url.searchParams.get('device_id') || undefined;
        const room = url.searchParams.get('room') || undefined;
        const period = (url.searchParams.get('period') || 'today') as
          | 'today'
          | 'week'
          | 'month'
          | 'custom';
        const from = url.searchParams.get('from') || undefined;
        const to = url.searchParams.get('to') || undefined;

        const summary = deps.queryService.getEnergyReport({
          homeId,
          deviceQuery,
          room,
          period,
          from,
          to
        });
        sendJson(res, 200, summary);
        return true;
      }

      if (method === 'GET' && path === '/api/energy/series') {
        const homeId = url.searchParams.get('home_id') || undefined;
        const deviceId = url.searchParams.get('device_id') || undefined;
        const channelId = url.searchParams.get('channel_id') || undefined;
        const hoursParam = url.searchParams.get('hours');
        const fromParam = url.searchParams.get('from');
        const toParam = url.searchParams.get('to');
        const maxPointsParam = url.searchParams.get('max_points');

        const series = deps.queryService.getEnergySeries({
          homeId,
          deviceId,
          channelId,
          hours: hoursParam ? Number(hoursParam) : 24,
          fromMs: fromParam ? toEpochMs(fromParam) : undefined,
          toMs: toParam ? toEpochMs(toParam) : undefined,
          maxPoints: maxPointsParam ? Number(maxPointsParam) : 300
        });
        sendJson(res, 200, { series });
        return true;
      }

      if (method === 'GET' && path === '/api/audit') {
        const actorType = (url.searchParams.get('actor_type') || undefined) as
          | 'mcp'
          | 'dashboard'
          | undefined;
        const actorName = url.searchParams.get('actor_name') || undefined;
        const deviceId = url.searchParams.get('device_id') || undefined;
        const limitParam = url.searchParams.get('limit');
        const logs = deps.queryService.listAuditLogs({
          actorType,
          actorName,
          deviceId,
          limit: limitParam ? Number(limitParam) : 100
        });
        sendJson(res, 200, { auditLogs: logs });
        return true;
      }

      if (method === 'GET' && path === '/api/alerts') {
        const homeId = url.searchParams.get('home_id') || undefined;
        const staleHoursParam = url.searchParams.get('stale_hours');
        const alerts = deps.queryService.getAlerts({
          homeId,
          staleHours: staleHoursParam ? Number(staleHoursParam) : undefined
        });
        sendJson(res, 200, { alerts });
        return true;
      }

      if (method === 'GET' && path === '/api/scenes') {
        const homeId = url.searchParams.get('home_id') || undefined;
        const scenes = await deps.queryService.listScenes(homeId);
        sendJson(res, 200, { scenes });
        return true;
      }

      if (method === 'GET' && path === '/api/routines') {
        const homeId = url.searchParams.get('home_id') || undefined;
        const rawKind = url.searchParams.get('kind');
        let kind: RoutineKind | undefined;
        if (rawKind !== null && rawKind !== '') {
          if (rawKind !== 'scene' && rawKind !== 'macro' && rawKind !== 'schedule') {
            throw new ValidationError(
              `Invalid routine kind "${rawKind}". Expected one of: scene, macro, schedule.`
            );
          }
          kind = rawKind;
        }
        const rawEnabled = url.searchParams.get('enabled');
        const enabled =
          rawEnabled === 'true' ? true : rawEnabled === 'false' ? false : undefined;
        const query = url.searchParams.get('q') || undefined;

        const routines = await deps.queryService.listRoutines({
          homeId,
          kind,
          enabled,
          query
        });
        const counts = {
          total: routines.length,
          scene: routines.filter((r) => r.kind === 'scene').length,
          macro: routines.filter((r) => r.kind === 'macro').length,
          schedule: routines.filter((r) => r.kind === 'schedule').length
        };
        sendJson(res, 200, { routines, counts });
        return true;
      }

      // Protected write endpoints (require unlocked Dashboard Cookie)
      if (method === 'POST' && path.startsWith('/api/devices/') && path.endsWith('/command')) {
        requireUnlocked(req, deps.config.dashboardCookieSecret);
        const rawId = decodeURIComponent(
          path.slice('/api/devices/'.length, -'/command'.length)
        );
        const deviceId = assertSafeIdentifier(rawId, 'deviceId');
        const payload = DeviceCommandBodySchema.parse(await readJsonBody(req));
        const { device, result } = await deps.commandService.executeDashboardCommand(
          deviceId,
          payload,
          DASHBOARD_PRINCIPAL
        );
        const latestDevice = deps.deviceRepo.getDeviceById(device.deviceId) ?? device;
        sendJson(res, result.status === 'rejected' ? 400 : 200, {
          deviceId: device.deviceId,
          device: latestDevice,
          result
        });
        return true;
      }

      if (method === 'PATCH' && path.startsWith('/api/devices/')) {
        requireUnlocked(req, deps.config.dashboardCookieSecret);
        const rawId = decodeURIComponent(path.slice('/api/devices/'.length));
        const deviceId = assertSafeIdentifier(rawId, 'deviceId');
        const patch = DevicePatchSchema.parse(await readJsonBody(req));
        const updated = deps.deviceRepo.updateDeviceMeta(deviceId, patch);
        if (!updated) {
          throw new NotFoundError(`Device not found: ${deviceId}`);
        }
        deps.sseBroker.broadcast('device_update', { device: updated });
        sendJson(res, 200, { device: updated });
        return true;
      }

      if (method === 'POST' && path.startsWith('/api/providers/') && path.endsWith('/sync')) {
        requireUnlocked(req, deps.config.dashboardCookieSecret);
        const rawProviderId = decodeURIComponent(
          path.slice('/api/providers/'.length, -'/sync'.length)
        );
        const providerId = assertSafeIdentifier(rawProviderId, 'providerId');
        const provider = deps.providerRegistry.get(providerId);
        if (!provider) {
          throw new NotFoundError(`Provider not found: ${providerId}`);
        }
        const snapshots = await provider.syncDevices();
        sendJson(res, 200, {
          provider: provider.id,
          syncedCount: snapshots.length,
          syncedAt: Date.now()
        });
        return true;
      }

      if (method === 'POST' && path === '/api/scenes/trigger') {
        requireUnlocked(req, deps.config.dashboardCookieSecret);
        const body = TriggerSceneSchema.parse(await readJsonBody(req));
        const result = await deps.commandService.triggerScene({
          homeId: body.homeId,
          sceneTitle: body.sceneTitle,
          principal: DASHBOARD_PRINCIPAL
        });
        sendJson(res, 200, { result });
        return true;
      }

      sendJson(res, 404, { error: 'API endpoint not found' });
      return true;
    } catch (err) {
      handleApiError(res, err, deps.logger);
      return true;
    }
  };
}

function requireUnlocked(req: IncomingMessage, cookieSecret: string): void {
  const unlocked = verifySessionCookie(req.headers.cookie, cookieSecret);
  if (!unlocked) {
    throw new AuthError('Dashboard is locked. Please unlock with password first.');
  }
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new ValidationError(`Request body exceeded ${maxBytes} bytes limit`);
    }
    chunks.push(buf);
  }

  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ValidationError('Invalid JSON request body');
  }
}

export function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(body));
}

function handleApiError(res: ServerResponse, err: unknown, logger: Logger): void {
  if (err instanceof z.ZodError) {
    sendJson(res, 400, {
      error: 'Validation error',
      details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
    });
    return;
  }
  if (err instanceof AppError) {
    sendJson(res, err.statusCode, {
      error: err.message,
      code: err.code,
      details: err.details
    });
    return;
  }
  logger.error('Unhandled API error', { error: err });
  sendJson(res, 500, { error: 'Internal server error' });
}
