import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApplication } from './app.js';
import { loadCoreConfig } from './config/config.js';
import { loadPhilioConfig } from './providers/philio/config.js';

function loadDotEnvIfPresent(): void {
  const envPath = resolve(process.cwd(), '.env');
  if (existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
  }
}

async function main(): Promise<void> {
  loadDotEnvIfPresent();

  const coreConfig = loadCoreConfig(process.env);
  const philioConfig = loadPhilioConfig(process.env);

  const app = createApplication({
    coreConfig,
    philioConfig
  });

  let shuttingDown = false;
  const handleSignal = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.logger.info(`Received ${signal}`);
    void app
      .stop()
      .then(() => process.exit(0))
      .catch((err) => {
        app.logger.error('Error during shutdown', { error: err });
        process.exit(1);
      });
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));

  await app.start();
}

main().catch((err) => {
  console.error('[iot_mcp_service] Fatal startup error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
