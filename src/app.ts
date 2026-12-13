import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CoreConfig } from './config/config.js';
import { ProviderRegistry, type IoTProvider } from './domain/provider.js';
import { createHttpServer, type ManagedHttpServer } from './http/server.js';
import { SseBroker } from './http/sse.js';
import { createMcpHttpHandler, type McpHttpHandler } from './mcp/server.js';
import type { PhilioConfig } from './providers/philio/config.js';
import { PhilioProvider } from './providers/philio/philio-provider.js';
import { CommandService } from './services/command-service.js';
import { EnergyTotalizer } from './services/energy-totalizer.js';
import { IngestionService } from './services/ingestion-service.js';
import { QueryService } from './services/query-service.js';
import { createLogger, type Logger } from './shared/logger.js';
import { AuditRepository } from './storage/audit-repo.js';
import { DeviceRepository } from './storage/device-repo.js';
import { EnergyRepository } from './storage/energy-repo.js';
import { EventRepository } from './storage/event-repo.js';
import { createSqliteDatabase, type SqliteDatabase } from './storage/sqlite.js';

export interface ApplicationOptions {
  coreConfig: CoreConfig;
  philioConfig?: PhilioConfig;
  publicDir?: string;
  logger?: Logger;
  extraProviders?: IoTProvider[];
  enableAutoRetentionTimer?: boolean;
}

export interface ApplicationInstance {
  start(): Promise<{ httpPort: number }>;
  stop(): Promise<void>;
  readonly db: SqliteDatabase;
  readonly deviceRepo: DeviceRepository;
  readonly eventRepo: EventRepository;
  readonly energyRepo: EnergyRepository;
  readonly auditRepo: AuditRepository;
  readonly energyTotalizer: EnergyTotalizer;
  readonly ingestionService: IngestionService;
  readonly commandService: CommandService;
  readonly queryService: QueryService;
  readonly providerRegistry: ProviderRegistry;
  readonly sseBroker: SseBroker;
  readonly mcpHandler: McpHttpHandler;
  readonly httpServer: ManagedHttpServer;
  readonly logger: Logger;
}

export function createApplication(options: ApplicationOptions): ApplicationInstance {
  const logger =
    options.logger ??
    createLogger({
      level: options.coreConfig.logLevel,
      logDir: options.coreConfig.logDir,
      maxSizeMb: options.coreConfig.logMaxSizeMb,
      maxFiles: options.coreConfig.logMaxFiles,
      writeToStdout: true
    });

  const db = createSqliteDatabase({
    dbPath: options.coreConfig.dbPath,
    retentionDays: options.coreConfig.retentionDays,
    logger,
    enableAutoRetentionTimer: options.enableAutoRetentionTimer
  });

  const deviceRepo = new DeviceRepository(db);
  const eventRepo = new EventRepository(db);
  const energyRepo = new EnergyRepository(db);
  const auditRepo = new AuditRepository(db);

  // Ensure default logical home exists
  deviceRepo.upsertHome({
    homeId: options.coreConfig.defaultHomeId,
    name: options.coreConfig.defaultHomeName,
    provider: 'philio',
    timezone: options.coreConfig.timezone,
    createdAt: Date.now()
  });

  const sseBroker = new SseBroker(logger);
  const energyTotalizer = new EnergyTotalizer(db, energyRepo);
  const ingestionService = new IngestionService({
    deviceRepo,
    eventRepo,
    energyTotalizer,
    onBroadcast: (eventName, payload) => sseBroker.broadcast(eventName, payload),
    logger
  });

  const providerRegistry = new ProviderRegistry();

  if (options.philioConfig?.enabled) {
    if (options.philioConfig.homeId !== options.coreConfig.defaultHomeId) {
      deviceRepo.upsertHome({
        homeId: options.philioConfig.homeId,
        name: options.philioConfig.homeId,
        provider: 'philio',
        timezone: options.coreConfig.timezone,
        createdAt: Date.now()
      });
    }
    const philio = new PhilioProvider({
      config: options.philioConfig,
      logger
    });
    philio.setEventSink(ingestionService);
    providerRegistry.register(philio);
  }

  for (const p of options.extraProviders ?? []) {
    p.setEventSink?.(ingestionService);
    providerRegistry.register(p);
  }

  const commandService = new CommandService({
    deviceRepo,
    auditRepo,
    providerRegistry,
    ingestionService,
    logger
  });

  const queryService = new QueryService({
    deviceRepo,
    eventRepo,
    energyRepo,
    auditRepo,
    providerRegistry,
    config: options.coreConfig
  });

  const mcpHandler = createMcpHttpHandler({
    config: options.coreConfig,
    queryService,
    commandService,
    logger
  });

  const publicDir = options.publicDir ?? resolveDefaultPublicDir();
  const httpServer = createHttpServer({
    config: options.coreConfig,
    queryService,
    commandService,
    deviceRepo,
    providerRegistry,
    sseBroker,
    mcpHandler,
    publicDir,
    logger
  });

  let stopped = false;

  return {
    async start() {
      await providerRegistry.startAll();
      const { port } = await httpServer.start();
      return { httpPort: port };
    },

    async stop() {
      if (stopped) return;
      stopped = true;
      logger.info('Graceful shutdown initiated');

      // 1. Stop HTTP, SSE, and MCP sessions
      await mcpHandler.dispose();
      await httpServer.stop();

      // 2-3. Drain & dispose providers (command queues + TCP sockets + timers)
      await providerRegistry.disposeAll();

      // 4. WAL checkpoint & close SQLite, then flush/close logger
      db.close();
      logger.info('Shutdown complete');
      logger.flush();
      logger.close();
    },

    db,
    deviceRepo,
    eventRepo,
    energyRepo,
    auditRepo,
    energyTotalizer,
    ingestionService,
    commandService,
    queryService,
    providerRegistry,
    sseBroker,
    mcpHandler,
    httpServer,
    logger
  };
}

function resolveDefaultPublicDir(): string {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const builtPublic = resolve(__dirname, 'public');
  if (existsSync(builtPublic)) {
    return builtPublic;
  }
  return resolve(__dirname, '..', 'web');
}
