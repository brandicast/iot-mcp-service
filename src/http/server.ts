import { existsSync, readFileSync, statSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import type { CoreConfig } from '../config/config.js';
import type { ProviderRegistry } from '../domain/provider.js';
import type { McpHttpHandler } from '../mcp/server.js';
import type { CommandService } from '../services/command-service.js';
import type { QueryService } from '../services/query-service.js';
import type { Logger } from '../shared/logger.js';
import { resolveSafeStaticPath } from '../shared/validation.js';
import type { DeviceRepository } from '../storage/device-repo.js';
import { createApiRouter } from './api-routes.js';
import type { SseBroker } from './sse.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

export interface HttpServerDeps {
  config: CoreConfig;
  queryService: QueryService;
  commandService: CommandService;
  deviceRepo: DeviceRepository;
  providerRegistry: ProviderRegistry;
  sseBroker: SseBroker;
  mcpHandler: McpHttpHandler;
  publicDir: string;
  logger: Logger;
}

export interface ManagedHttpServer {
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
  getPort(): number;
}

export function createHttpServer(deps: HttpServerDeps): ManagedHttpServer {
  const apiRouter = createApiRouter({
    config: deps.config,
    queryService: deps.queryService,
    commandService: deps.commandService,
    deviceRepo: deps.deviceRepo,
    providerRegistry: deps.providerRegistry,
    sseBroker: deps.sseBroker,
    logger: deps.logger
  });

  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  let boundPort = deps.config.httpPort;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const hostHeader = req.headers.host || 'localhost';
    const url = new URL(req.url || '/', `http://${hostHeader}`);

    // MCP Streamable HTTP endpoint
    if (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) {
      await deps.mcpHandler.handle(req, res);
      return;
    }

    // Dashboard REST & SSE API
    if (url.pathname.startsWith('/api/')) {
      await apiRouter(req, res, url);
      return;
    }

    // Static Dashboard Assets (GET / HEAD only)
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    serveStatic(url.pathname, method === 'HEAD', deps.publicDir, res);
  };

  return {
    async start() {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          const addr = server.address();
          if (addr && typeof addr === 'object') {
            boundPort = addr.port;
          }
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(deps.config.httpPort, deps.config.httpHost);
      });

      deps.logger.info('HTTP server listening', {
        host: deps.config.httpHost,
        port: boundPort
      });
      return { host: deps.config.httpHost, port: boundPort };
    },

    async stop() {
      deps.sseBroker.closeAll();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },

    getPort() {
      return boundPort;
    }
  };
}

function serveStatic(
  urlPath: string,
  headOnly: boolean,
  publicDir: string,
  res: ServerResponse
): void {
  const requested = urlPath === '/' ? '/index.html' : urlPath;
  let targetPath = resolveSafeStaticPath(publicDir, requested);

  if (!targetPath) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad path');
    return;
  }

  // SPA fallback to index.html if file does not exist and has no extension
  if (!existsSync(targetPath) || statSync(targetPath).isDirectory()) {
    if (extname(requested) === '') {
      targetPath = join(publicDir, 'index.html');
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
  }

  if (!existsSync(targetPath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Dashboard assets not found');
    return;
  }

  const ext = extname(targetPath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const content = readFileSync(targetPath);

  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': content.byteLength,
    'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=3600'
  });
  if (headOnly) {
    res.end();
  } else {
    res.end(content);
  }
}
