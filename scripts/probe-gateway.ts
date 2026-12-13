import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { PhilioCgiClient } from '../src/providers/philio/cgi-client.js';
import { loadPhilioConfig } from '../src/providers/philio/config.js';
import { decodeDeviceSnapshot, parseJsonGetAllMetadata } from '../src/providers/philio/decoder.js';
import { createLogger } from '../src/shared/logger.js';
import { redactDeep } from '../src/shared/redactor.js';
import { normalizeMac } from '../src/shared/validation.js';

/**
 * Local read-only sanitized probe script (`npm run probe:gateway`).
 * Reads .env locally, queries getinterface/getdevice/jsongetall, and outputs redacted schema summary.
 */
async function main(): Promise<void> {
  const envPath = resolve(process.cwd(), '.env');
  if (existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
  }

  const config = loadPhilioConfig(process.env);
  const logger = createLogger({ level: 'warn', writeToStdout: true });
  const client = new PhilioCgiClient({
    host: config.gatewayHost,
    port: config.gatewayPort,
    user: config.gatewayUser,
    pass: config.gatewayPass,
    timeoutMs: config.gatewayTimeoutMs,
    logger
  });

  console.log(`Probing Philio Gateway at http://${config.gatewayHost}:${config.gatewayPort} ...`);

  const ifaceRes = await client.sdkCommand({ cmd: 'getinterface', uid: 0 });
  const iface = ifaceRes.iface?.[0];
  const ifaceUid = iface?.uid ?? 256;
  const hwObj = Array.isArray(ifaceRes.hw) ? ifaceRes.hw[0] : ifaceRes.hw;
  const mac = normalizeMac(hwObj?.mac);

  const [devRes, metaRes, status] = await Promise.all([
    client.sdkCommand({ cmd: 'getdevice', uid: ifaceUid }),
    client.networkJson('jsongetall').catch(() => null),
    client.getGatewayStatus().catch(() => null)
  ]);

  const metadata = metaRes ? parseJsonGetAllMetadata(metaRes, config.homeId) : undefined;
  const devices = Array.isArray(devRes.device) ? devRes.device : [];

  const summary = {
    gateway: {
      model: hwObj?.model ?? null,
      version: hwObj?.version ?? null,
      revision: hwObj?.revision ?? null,
      interfaceUid: ifaceUid,
      panid: iface?.panid ?? null,
      status
    },
    scenesCount: metadata?.scenes.length ?? 0,
    devicesCount: devices.length,
    devices: devices.map((raw) => {
      const decoded = decodeDeviceSnapshot({
        gatewayMac: mac,
        interfaceUid: ifaceUid,
        homeId: config.homeId,
        rawDevice: raw,
        metadata,
        importNames: true
      });
      return {
        uid: raw.uid,
        productCode: decoded.productCode,
        modelName: decoded.modelName,
        suggestedAlias: decoded.suggestedAlias,
        suggestedRoom: decoded.suggestedRoom,
        powerSource: decoded.powerSource,
        batteryLevel: decoded.batteryLevel,
        channels: decoded.channels.map((c) => ({
          channelId: c.channelId,
          funcType: c.funcType,
          ctrlType: c.ctrlType,
          capability: c.capability,
          stateText: c.stateText,
          numericValue: c.numericValue,
          unit: c.unit
        }))
      };
    })
  };

  console.log(JSON.stringify(redactDeep(summary), null, 2));
}

main().catch((err) => {
  console.error('Probe failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
