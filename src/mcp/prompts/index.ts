import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { QueryService } from '../../services/query-service.js';

export function registerIotPrompts(server: McpServer, queryService: QueryService): void {
  server.registerPrompt(
    'daily_home_report',
    {
      title: 'Daily Home Report',
      description: 'Summarize today temperature/humidity/air-quality trends, motion/door activity, and energy usage.',
      argsSchema: {
        home_id: z.string().optional()
      }
    },
    async (args) => {
      const overview = queryService.getOverviewSummary(args.home_id);
      const events = queryService.queryEvents({
        homeId: args.home_id,
        fromMs: Date.now() - 86_400_000,
        limit: 100
      });
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Please produce a concise daily smart-home briefing based on the current state below.\n` +
                `Highlight: (1) temperature, humidity, and air quality (eCO2/TVOC) per room, ` +
                `(2) notable motion/door triggers, (3) today energy usage and active switches, and (4) any warnings.\n\n` +
                `Overview:\n${JSON.stringify(overview, null, 2)}\n\n` +
                `Recent 24h Events (${events.length}):\n${JSON.stringify(events.slice(0, 40), null, 2)}`
            }
          }
        ]
      };
    }
  );

  server.registerPrompt(
    'energy_usage_analysis',
    {
      title: 'Energy Usage Analysis',
      description: 'Analyze smart plug power distribution, standby consumption, and power-loss meter resets.',
      argsSchema: {
        period: z.enum(['today', 'week', 'month']).optional()
      }
    },
    async (args) => {
      const report = queryService.getEnergyReport({
        period: args.period ?? 'week'
      });
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Analyze smart plug electricity usage for period "${report.period}".\n` +
                `Identify top consumers, abnormal always-on standby loads, estimated cost, and whether any plug experienced power-loss counter resets (resetCount > 0).\n\n` +
                `Energy Report:\n${JSON.stringify(report, null, 2)}`
            }
          }
        ]
      };
    }
  );

  server.registerPrompt(
    'device_health_audit',
    {
      title: 'Device Health Audit',
      description: 'Inspect battery levels, stale sensors, gateway connectivity, and queued wakeup packets.',
      argsSchema: {
        stale_hours: z.string().optional()
      }
    },
    async (args) => {
      const staleHours = args.stale_hours ? Number(args.stale_hours) : 24;
      const alerts = queryService.getAlerts({
        staleHours: Number.isFinite(staleHours) ? staleHours : 24
      });
      const health = queryService.getHealth();
      const devices = queryService.listDevices();
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Perform a device and gateway health audit.\n` +
                `Check low batteries, stale sleeping sensors, failed nodes, weak RSSI, and Philio TCP/CGI gateway health.\n\n` +
                `Health:\n${JSON.stringify(health, null, 2)}\n\n` +
                `Alerts (${alerts.length}):\n${JSON.stringify(alerts, null, 2)}\n\n` +
                `Devices (${devices.length}):\n${JSON.stringify(
                  devices.map((d) => ({
                    deviceId: d.deviceId,
                    alias: d.alias,
                    room: d.room,
                    modelName: d.modelName,
                    powerSource: d.powerSource,
                    batteryLevel: d.batteryLevel,
                    lowBattery: d.lowBattery,
                    onlineStatus: d.onlineStatus,
                    lastSeenAt: d.lastSeenAt
                  })),
                  null,
                  2
                )}`
            }
          }
        ]
      };
    }
  );
}
