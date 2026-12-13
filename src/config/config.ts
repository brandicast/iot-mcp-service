import { z } from 'zod';
import type { LogLevel } from '../shared/logger.js';

export type AuthRole = 'readonly' | 'control' | 'admin';

export interface McpTokenConfig {
  id: string;
  name: string;
  role: AuthRole;
  token: string;
}

export interface CoreConfig {
  httpHost: string;
  httpPort: number;
  dbPath: string;
  retentionDays: number;
  logDir: string;
  logLevel: LogLevel;
  logMaxSizeMb: number;
  logMaxFiles: number;
  defaultHomeId: string;
  defaultHomeName: string;
  timezone: string;
  energyPricePerKwh: number;
  mcpTokens: McpTokenConfig[];
  dashboardAdminPassHash: string;
  dashboardCookieSecret: string;
  dashboardCookieTtlDays: number;
}

const McpTokenSchema = z.object({
  name: z.string().min(1),
  role: z.enum(['readonly', 'control', 'admin']),
  token: z.string().min(1)
});

function parseMcpTokens(raw: string | undefined): McpTokenConfig[] {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();

  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as unknown;
    const arr = z.array(McpTokenSchema).parse(parsed);
    return arr.map((item, idx) => ({
      id: `tok_${idx}_${item.name}`,
      name: item.name,
      role: item.role,
      token: item.token
    }));
  }

  // Semicolon or comma separated: name:role:token
  const entries = trimmed
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean);

  return entries.map((entry, idx) => {
    const parts = entry.split(':');
    if (parts.length < 3) {
      throw new Error(`Invalid MCP_TOKENS entry at index ${idx}: expected name:role:token`);
    }
    const name = parts[0]!.trim();
    const role = parts[1]!.trim();
    const token = parts.slice(2).join(':').trim();
    const validated = McpTokenSchema.parse({ name, role, token });
    return {
      id: `tok_${idx}_${validated.name}`,
      name: validated.name,
      role: validated.role,
      token: validated.token
    };
  });
}

const CoreEnvSchema = z.object({
  HTTP_HOST: z.string().default('0.0.0.0'),
  HTTP_PORT: z.coerce.number().int().min(0).max(65535).default(3010),
  DB_PATH: z.string().default('./data/iot.db'),
  RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  LOG_DIR: z.string().default('./logs'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  LOG_MAX_SIZE_MB: z.coerce.number().min(1).max(500).default(10),
  LOG_MAX_FILES: z.coerce.number().int().min(1).max(50).default(5),
  DEFAULT_HOME_ID: z.string().min(1).default('home-main'),
  DEFAULT_HOME_NAME: z.string().min(1).default('Main Home'),
  TIMEZONE: z.string().min(1).default('Asia/Taipei'),
  ENERGY_PRICE_PER_KWH: z.coerce.number().min(0).default(4.0),
  MCP_TOKENS: z.string().optional(),
  DASHBOARD_ADMIN_PASS_HASH: z.string().default(''),
  DASHBOARD_COOKIE_SECRET: z.string().default(''),
  DASHBOARD_COOKIE_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30)
});

/**
 * Pure configuration loader for core service settings (zero Philio coupling, zero import side effects).
 */
export function loadCoreConfig(env: NodeJS.ProcessEnv): CoreConfig {
  const parsed = CoreEnvSchema.parse(env);
  return {
    httpHost: parsed.HTTP_HOST,
    httpPort: parsed.HTTP_PORT,
    dbPath: parsed.DB_PATH,
    retentionDays: parsed.RETENTION_DAYS,
    logDir: parsed.LOG_DIR,
    logLevel: parsed.LOG_LEVEL,
    logMaxSizeMb: parsed.LOG_MAX_SIZE_MB,
    logMaxFiles: parsed.LOG_MAX_FILES,
    defaultHomeId: parsed.DEFAULT_HOME_ID,
    defaultHomeName: parsed.DEFAULT_HOME_NAME,
    timezone: parsed.TIMEZONE,
    energyPricePerKwh: parsed.ENERGY_PRICE_PER_KWH,
    mcpTokens: parseMcpTokens(parsed.MCP_TOKENS),
    dashboardAdminPassHash: parsed.DASHBOARD_ADMIN_PASS_HASH,
    dashboardCookieSecret: parsed.DASHBOARD_COOKIE_SECRET,
    dashboardCookieTtlDays: parsed.DASHBOARD_COOKIE_TTL_DAYS
  };
}
