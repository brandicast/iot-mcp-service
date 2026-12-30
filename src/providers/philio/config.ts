import { z } from 'zod';

export interface PhilioConfig {
  enabled: boolean;
  homeId: string;
  gatewayHost: string;
  gatewayPort: number;
  gatewayUser: string;
  gatewayPass: string;
  gatewayTimeoutMs: number;
  tcpHost: string;
  tcpPort: number;
  tcpMaxBufferBytes: number;
  queueMaxRetries: number;
  syncIntervalMs: number;
  importGatewayNames: boolean;
  plugInOfflineMissCount: number;
  plugInReprobeIntervalMs: number;
}

const PhilioEnvSchema = z.object({
  PHILIO_ENABLED: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? true : v.toLowerCase() !== 'false' && v !== '0')),
  PHILIO_HOME_ID: z.string().min(1).default('home-main'),
  PHILIO_GATEWAY_HOST: z.string().min(1).default('192.168.1.100'),
  PHILIO_GATEWAY_PORT: z.coerce.number().int().min(1).max(65535).default(80),
  PHILIO_GATEWAY_USER: z.string().default('admin'),
  PHILIO_GATEWAY_PASS: z.string().default(''),
  PHILIO_GATEWAY_TIMEOUT_MS: z.coerce.number().int().min(500).max(60000).default(8000),
  PHILIO_TCP_HOST: z.string().default('0.0.0.0'),
  PHILIO_TCP_PORT: z.coerce.number().int().min(0).max(65535).default(9613),
  PHILIO_TCP_MAX_BUFFER_BYTES: z.coerce.number().int().min(4096).max(4_194_304).default(262_144),
  PHILIO_QUEUE_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  PHILIO_SYNC_INTERVAL_MS: z.coerce.number().int().min(0).default(300_000),
  PHILIO_IMPORT_GATEWAY_NAMES: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? true : v.toLowerCase() !== 'false' && v !== '0')),
  PHILIO_PLUGIN_OFFLINE_MISS_COUNT: z.coerce.number().int().min(1).max(10).default(2),
  PHILIO_PLUGIN_REPROBE_INTERVAL_MS: z.coerce.number().int().min(0).default(900_000)
});

/**
 * Pure configuration loader for Philio Gateway provider (isolated from CoreConfig).
 */
export function loadPhilioConfig(env: NodeJS.ProcessEnv): PhilioConfig {
  const parsed = PhilioEnvSchema.parse(env);
  return {
    enabled: parsed.PHILIO_ENABLED,
    homeId: parsed.PHILIO_HOME_ID,
    gatewayHost: parsed.PHILIO_GATEWAY_HOST,
    gatewayPort: parsed.PHILIO_GATEWAY_PORT,
    gatewayUser: parsed.PHILIO_GATEWAY_USER,
    gatewayPass: parsed.PHILIO_GATEWAY_PASS,
    gatewayTimeoutMs: parsed.PHILIO_GATEWAY_TIMEOUT_MS,
    tcpHost: parsed.PHILIO_TCP_HOST,
    tcpPort: parsed.PHILIO_TCP_PORT,
    tcpMaxBufferBytes: parsed.PHILIO_TCP_MAX_BUFFER_BYTES,
    queueMaxRetries: parsed.PHILIO_QUEUE_MAX_RETRIES,
    syncIntervalMs: parsed.PHILIO_SYNC_INTERVAL_MS,
    importGatewayNames: parsed.PHILIO_IMPORT_GATEWAY_NAMES,
    plugInOfflineMissCount: parsed.PHILIO_PLUGIN_OFFLINE_MISS_COUNT,
    plugInReprobeIntervalMs: parsed.PHILIO_PLUGIN_REPROBE_INTERVAL_MS
  };
}
