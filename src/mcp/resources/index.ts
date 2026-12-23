import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { QueryService } from '../../services/query-service.js';

export function registerIotResources(server: McpServer, queryService: QueryService): void {
  server.registerResource(
    'homes',
    'iot://homes',
    {
      title: 'IoT Homes',
      description: 'All configured homes and provider health summaries',
      mimeType: 'application/json'
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(
            {
              homes: queryService.listHomes(),
              health: queryService.getHealth()
            },
            null,
            2
          )
        }
      ]
    })
  );

  server.registerResource(
    'devices',
    'iot://devices',
    {
      title: 'All IoT Devices',
      description: 'Full list of normalized devices with aliases, rooms, power status, and channels',
      mimeType: 'application/json'
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify({ devices: queryService.listDevices() }, null, 2)
        }
      ]
    })
  );

  server.registerResource(
    'device-state',
    new ResourceTemplate('iot://devices/{device_id}/state', {
      list: async () => ({
        resources: queryService.listDevices().map((d) => ({
          uri: `iot://devices/${encodeURIComponent(d.deviceId)}/state`,
          name: d.alias || d.modelName || d.deviceId,
          mimeType: 'application/json'
        }))
      })
    }),
    {
      title: 'Device State Snapshot',
      description: 'Detailed channel state, battery, and energy counter for a single device',
      mimeType: 'application/json'
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.device_id)
        ? variables.device_id[0]
        : variables.device_id;
      const decodedId = decodeURIComponent(String(rawId ?? ''));
      const device = queryService.getDeviceState(decodedId);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify({ device }, null, 2)
          }
        ]
      };
    }
  );

  server.registerResource(
    'summary-overview',
    'iot://summary/overview',
    {
      title: 'Home Overview Summary',
      description: 'Live environmental readings by room, all switches with on/off state (switches) plus activeSwitches, today energy usage, and alerts',
      mimeType: 'application/json'
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(queryService.getOverviewSummary(), null, 2)
        }
      ]
    })
  );

  server.registerResource(
    'routines',
    'iot://routines',
    {
      title: 'Gateway Routines',
      description: 'All configured schedules, macros, and scenes with resolved device aliases, rooms, triggers, and actions',
      mimeType: 'application/json'
    },
    async (uri) => {
      const routines = await queryService.listRoutines();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify({ count: routines.length, routines }, null, 2)
          }
        ]
      };
    }
  );
}
