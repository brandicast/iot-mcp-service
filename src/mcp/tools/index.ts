import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AuthRole } from '../../config/config.js';
import type { AuthPrincipal, Capability } from '../../domain/models.js';
import { hasRole } from '../../http/auth.js';
import type { CommandService } from '../../services/command-service.js';
import type { QueryService } from '../../services/query-service.js';
import type { Logger } from '../../shared/logger.js';
import { toEpochMs } from '../../shared/time.js';

function jsonContent(data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data, null, 2)
      }
    ]
  };
}

function errorContent(message: string) {
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: message
      }
    ]
  };
}

export function registerIotTools(
  server: McpServer,
  principal: AuthPrincipal,
  queryService: QueryService,
  commandService: CommandService,
  logger?: Logger
): void {
  const loggedTool = <TArgs>(
    toolName: string,
    handler: (args: TArgs) => Promise<{
      isError?: boolean;
      content: Array<{ type: 'text'; text: string }>;
    }>
  ) => {
    return async (args: TArgs) => {
      const startedAt = Date.now();
      try {
        const out = await handler(args);
        const durationMs = Date.now() - startedAt;
        const isErr = out.isError === true;
        const text = out.content[0]?.text ?? '';
        let deviceId: string | undefined;
        let respCode: number | undefined;
        let resultStatus: string | undefined;

        if (!isErr && text.startsWith('{')) {
          try {
            const parsed = JSON.parse(text) as {
              deviceId?: unknown;
              result?: { status?: unknown; respCode?: unknown };
            };
            if (typeof parsed.deviceId === 'string') deviceId = parsed.deviceId;
            if (typeof parsed.result?.status === 'string') resultStatus = parsed.result.status;
            if (typeof parsed.result?.respCode === 'number') respCode = parsed.result.respCode;
          } catch {
            // Ignore non-JSON output
          }
        }

        logger?.info('MCP tool call', {
          actor: principal.actorName,
          role: principal.role,
          tool: toolName,
          status: isErr ? 'error' : (resultStatus ?? 'ok'),
          durationMs,
          ...(deviceId ? { deviceId } : {}),
          ...(respCode !== undefined ? { respCode } : {}),
          ...(isErr && text ? { error: text.slice(0, 160) } : {})
        });
        return out;
      } catch (err) {
        const durationMs = Date.now() - startedAt;
        logger?.error('MCP tool call failed', {
          actor: principal.actorName,
          role: principal.role,
          tool: toolName,
          status: 'error',
          durationMs,
          error: err instanceof Error ? err.message : String(err)
        });
        throw err;
      }
    };
  };

  const ensureRole = (required: AuthRole, toolName: string, payload: unknown): string | null => {
    if (hasRole(principal.role, required)) return null;
    const reason = `Forbidden: tool "${toolName}" requires "${required}" role, but token "${principal.actorName}" has "${principal.role}" role.`;
    commandService.recordRejectedAttempt({
      principal,
      command: toolName,
      payload,
      reason
    });
    return reason;
  };

  // 1. list_devices (readonly)
  server.registerTool(
    'list_devices',
    {
      title: 'List IoT Devices',
      description: 'Filter and list devices with latest channel states, battery, room, and alias.',
      inputSchema: {
        home_id: z.string().optional(),
        room: z.string().optional(),
        capability: z.string().optional(),
        low_battery_only: z.boolean().optional(),
        query: z.string().optional()
      }
    },
    loggedTool('list_devices', async (args) => {
      const devices = queryService.listDevices({
        homeId: args.home_id,
        room: args.room,
        capability: args.capability as Capability | undefined,
        lowBatteryOnly: args.low_battery_only,
        query: args.query
      });
      return jsonContent({ count: devices.length, devices });
    })
  );

  // 2. get_device_state (readonly)
  server.registerTool(
    'get_device_state',
    {
      title: 'Get Device State',
      description: 'Get full channel snapshot, battery status, and energy counter for a device by device_id, uid, alias, or room.',
      inputSchema: {
        device_query: z.string().min(1)
      }
    },
    loggedTool('get_device_state', async (args) => {
      try {
        const device = queryService.getDeviceState(args.device_query);
        return jsonContent({ device });
      } catch (err) {
        return errorContent(err instanceof Error ? err.message : String(err));
      }
    })
  );

  // 3. query_events (readonly)
  server.registerTool(
    'query_events',
    {
      title: 'Query Historical Events',
      description: 'Query normalized IoT events within the 30-day retention window.',
      inputSchema: {
        home_id: z.string().optional(),
        device_id: z.string().optional(),
        room: z.string().optional(),
        event_code: z.string().optional(),
        capability: z.string().optional(),
        from: z.union([z.string(), z.number()]).optional(),
        to: z.union([z.string(), z.number()]).optional(),
        limit: z.number().int().min(1).max(500).optional()
      }
    },
    loggedTool('query_events', async (args) => {
      const events = queryService.queryEvents({
        homeId: args.home_id,
        deviceId: args.device_id,
        room: args.room,
        eventCode: args.event_code,
        capability: args.capability as Capability | undefined,
        fromMs: args.from !== undefined ? toEpochMs(args.from) : undefined,
        toMs: args.to !== undefined ? toEpochMs(args.to) : undefined,
        limit: args.limit ?? 100
      });
      return jsonContent({ count: events.length, events });
    })
  );

  // 4. get_alerts (readonly)
  server.registerTool(
    'get_alerts',
    {
      title: 'Get Device & Safety Alerts',
      description: 'Aggregate low battery, stale/offline nodes, weak RSSI, incomplete inclusions (1008), tamper, overload, safety hazards, queued wakeup packets, and meter resets.',
      inputSchema: {
        home_id: z.string().optional(),
        stale_hours: z.number().min(0.1).max(720).optional()
      }
    },
    loggedTool('get_alerts', async (args) => {
      const alerts = queryService.getAlerts({
        homeId: args.home_id,
        staleHours: args.stale_hours
      });
      return jsonContent({ count: alerts.length, alerts });
    })
  );

  // 5. get_energy_report (readonly)
  server.registerTool(
    'get_energy_report',
    {
      title: 'Get Energy Usage Report',
      description: 'Calculate interval energy usage (SUM(delta_kwh)), power stats, cost estimate, and power-loss reset compensation counts.',
      inputSchema: {
        device_id: z.string().optional(),
        room: z.string().optional(),
        home_id: z.string().optional(),
        period: z.enum(['today', 'week', 'month', 'custom']).optional(),
        from: z.union([z.string(), z.number()]).optional(),
        to: z.union([z.string(), z.number()]).optional()
      }
    },
    loggedTool('get_energy_report', async (args) => {
      try {
        const report = queryService.getEnergyReport({
          deviceQuery: args.device_id,
          room: args.room,
          homeId: args.home_id,
          period: args.period,
          from: args.from,
          to: args.to
        });
        return jsonContent(report);
      } catch (err) {
        return errorContent(err instanceof Error ? err.message : String(err));
      }
    })
  );

  // 6. control_switch (control)
  server.registerTool(
    'control_switch',
    {
      title: 'Control Switch',
      description: 'Turn an AC switch or smart plug on or off via RF Busy serial queue.',
      inputSchema: {
        device_query: z.string().min(1),
        state: z.enum(['on', 'off']),
        channel_id: z.string().optional()
      }
    },
    loggedTool('control_switch', async (args) => {
      const denied = ensureRole('control', 'control_switch', args);
      if (denied) return errorContent(denied);
      try {
        const { device, result } = await commandService.controlSwitch({
          deviceQuery: args.device_query,
          state: args.state,
          channelId: args.channel_id,
          principal
        });
        return jsonContent({ deviceId: device.deviceId, alias: device.alias, result });
      } catch (err) {
        return errorContent(err instanceof Error ? err.message : String(err));
      }
    })
  );

  // 7. set_dimmer (control)
  server.registerTool(
    'set_dimmer',
    {
      title: 'Set Dimmer Level',
      description: 'Set brightness percentage (0-100) for a dimmer device.',
      inputSchema: {
        device_query: z.string().min(1),
        level: z.number().min(0).max(100),
        channel_id: z.string().optional()
      }
    },
    loggedTool('set_dimmer', async (args) => {
      const denied = ensureRole('control', 'set_dimmer', args);
      if (denied) return errorContent(denied);
      try {
        const { device, result } = await commandService.setDimmer({
          deviceQuery: args.device_query,
          level: args.level,
          channelId: args.channel_id,
          principal
        });
        return jsonContent({ deviceId: device.deviceId, alias: device.alias, result });
      } catch (err) {
        return errorContent(err instanceof Error ? err.message : String(err));
      }
    })
  );

  // 8. trigger_scene (control)
  server.registerTool(
    'trigger_scene',
    {
      title: 'Trigger Gateway Scene',
      description: 'Execute a configured scene on the gateway by title.',
      inputSchema: {
        home_id: z.string().optional(),
        scene_title: z.string().min(1)
      }
    },
    loggedTool('trigger_scene', async (args) => {
      const denied = ensureRole('control', 'trigger_scene', args);
      if (denied) return errorContent(denied);
      try {
        const result = await commandService.triggerScene({
          homeId: args.home_id,
          sceneTitle: args.scene_title,
          principal
        });
        return jsonContent({ result });
      } catch (err) {
        return errorContent(err instanceof Error ? err.message : String(err));
      }
    })
  );

  // 9. refresh_device_state (control)
  server.registerTool(
    'refresh_device_state',
    {
      title: 'Refresh Device State',
      description: 'Actively poll an AC/USB always-listening device for fresh switch, meter, or sensor readings. Rejected for battery devices.',
      inputSchema: {
        device_query: z.string().min(1)
      }
    },
    loggedTool('refresh_device_state', async (args) => {
      const denied = ensureRole('control', 'refresh_device_state', args);
      if (denied) return errorContent(denied);
      try {
        const { device, result } = await commandService.refreshDeviceState({
          deviceQuery: args.device_query,
          principal
        });
        if (result.status === 'rejected') {
          return errorContent(result.message);
        }
        return jsonContent({ deviceId: device.deviceId, result });
      } catch (err) {
        return errorContent(err instanceof Error ? err.message : String(err));
      }
    })
  );

  // 10. set_device_config (admin)
  server.registerTool(
    'set_device_config',
    {
      title: 'Set Device Z-Wave Configuration',
      description: 'Update a Z-Wave device configuration parameter (admin role required). Battery devices queue the parameter until wakeup.',
      inputSchema: {
        device_query: z.string().min(1),
        param_key: z.string().min(1),
        value: z.union([z.string(), z.number()]),
        size: z.number().int().refine((n) => [1, 2, 4].includes(n), 'size must be 1, 2, or 4')
      }
    },
    loggedTool('set_device_config', async (args) => {
      const denied = ensureRole('admin', 'set_device_config', args);
      if (denied) return errorContent(denied);
      try {
        const { device, result } = await commandService.setDeviceConfig({
          deviceQuery: args.device_query,
          paramKey: args.param_key,
          value: args.value,
          size: args.size,
          principal
        });
        return jsonContent({ deviceId: device.deviceId, result });
      } catch (err) {
        return errorContent(err instanceof Error ? err.message : String(err));
      }
    })
  );

  // 11. list_routines (readonly)
  server.registerTool(
    'list_routines',
    {
      title: 'List Gateway Routines',
      description: 'List configured gateway schedules, macros (automation rules), and scenes with resolved device aliases, rooms, triggers, and actions.',
      inputSchema: {
        home_id: z.string().optional(),
        kind: z.enum(['scene', 'macro', 'schedule']).optional(),
        enabled: z.boolean().optional(),
        query: z.string().optional()
      }
    },
    loggedTool('list_routines', async (args) => {
      try {
        const routines = await queryService.listRoutines({
          homeId: args.home_id,
          kind: args.kind,
          enabled: args.enabled,
          query: args.query
        });
        const counts = {
          scene: routines.filter((r) => r.kind === 'scene').length,
          macro: routines.filter((r) => r.kind === 'macro').length,
          schedule: routines.filter((r) => r.kind === 'schedule').length
        };
        return jsonContent({ count: routines.length, counts, routines });
      } catch (err) {
        return errorContent(err instanceof Error ? err.message : String(err));
      }
    })
  );
}
