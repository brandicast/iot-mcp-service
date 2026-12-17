import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { CoreConfig } from '../config/config.js';
import type { AuthPrincipal } from '../domain/models.js';
import { readJsonBody, sendJson } from '../http/api-routes.js';
import { authenticateMcpBearer } from '../http/auth.js';
import type { CommandService } from '../services/command-service.js';
import type { QueryService } from '../services/query-service.js';
import { AppError } from '../shared/errors.js';
import type { Logger } from '../shared/logger.js';
import { registerIotPrompts } from './prompts/index.js';
import { registerIotResources } from './resources/index.js';
import { registerIotTools } from './tools/index.js';

interface McpSessionEntry {
  sessionId: string;
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  principal: AuthPrincipal;
  lastActiveAt: number;
}

export interface McpHttpHandler {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  dispose(): Promise<void>;
  getActiveSessionCount(): number;
}

export interface McpServerDeps {
  config: CoreConfig;
  queryService: QueryService;
  commandService: CommandService;
  logger: Logger;
}

const MAX_MCP_SESSIONS = 64;
const SESSION_IDLE_TTL_MS = 30 * 60 * 1000;

export function createMcpHttpHandler(deps: McpServerDeps): McpHttpHandler {
  const sessions = new Map<string, McpSessionEntry>();

  const sweepTimer = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_TTL_MS;
    for (const [id, entry] of sessions.entries()) {
      if (entry.lastActiveAt < cutoff) {
        sessions.delete(id);
        void entry.transport.close().catch(() => {});
        void entry.server.close().catch(() => {});
      }
    }
  }, 60_000);
  sweepTimer.unref();

  const buildMcpServer = (principal: AuthPrincipal): McpServer => {
    const server = new McpServer(
      {
        name: 'iot-mcp-service',
        version: '1.0.0'
      },
      {
        capabilities: {
          logging: {}
        }
      }
    );

    registerIotTools(server, principal, deps.queryService, deps.commandService, deps.logger);
    registerIotResources(server, deps.queryService);
    registerIotPrompts(server, deps.queryService);
    return server;
  };

  return {
    async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const principal = authenticateMcpBearer(req.headers.authorization, deps.config.mcpTokens);
      if (!principal) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="iot-mcp-service"');
        sendJson(res, 401, {
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Unauthorized: valid Bearer token required' },
          id: null
        });
        return;
      }

      const method = (req.method || 'GET').toUpperCase();
      const rawSessionId = req.headers['mcp-session-id'];
      const sessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId;

      if (method === 'POST') {
        let parsedBody: unknown;
        try {
          parsedBody = await readJsonBody(req, 256 * 1024);
        } catch (err) {
          const msg = err instanceof AppError ? err.message : 'Invalid JSON payload';
          sendJson(res, 400, {
            jsonrpc: '2.0',
            error: { code: -32700, message: msg },
            id: null
          });
          return;
        }

        if (sessionId) {
          const existing = sessions.get(sessionId);
          if (!existing) {
            sendJson(res, 404, {
              jsonrpc: '2.0',
              error: { code: -32001, message: 'MCP session not found' },
              id: null
            });
            return;
          }
          if (existing.principal.tokenId !== principal.tokenId) {
            sendJson(res, 403, {
              jsonrpc: '2.0',
              error: { code: -32003, message: 'Forbidden: session belongs to a different token' },
              id: null
            });
            return;
          }
          existing.lastActiveAt = Date.now();
          await existing.transport.handleRequest(req, res, parsedBody);
          return;
        }

        if (!isInitializeRequest(parsedBody)) {
          sendJson(res, 400, {
            jsonrpc: '2.0',
            error: {
              code: -32600,
              message: 'Bad Request: missing mcp-session-id for non-initialize request'
            },
            id: null
          });
          return;
        }

        if (sessions.size >= MAX_MCP_SESSIONS) {
          sendJson(res, 503, {
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Server busy: maximum MCP sessions reached' },
            id: null
          });
          return;
        }

        const mcpServer = buildMcpServer(principal);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (newSessionId) => {
            sessions.set(newSessionId, {
              sessionId: newSessionId,
              server: mcpServer,
              transport,
              principal,
              lastActiveAt: Date.now()
            });
            deps.logger.info('MCP session initialized', {
              sessionId: newSessionId,
              actor: principal.actorName,
              role: principal.role
            });
          },
          onsessionclosed: (closedId) => {
            sessions.delete(closedId);
          }
        });

        transport.onclose = () => {
          if (transport.sessionId) {
            sessions.delete(transport.sessionId);
          }
        };

        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      if (method === 'GET' || method === 'DELETE') {
        if (!sessionId) {
          sendJson(res, 400, {
            jsonrpc: '2.0',
            error: { code: -32600, message: 'Missing mcp-session-id header' },
            id: null
          });
          return;
        }
        const existing = sessions.get(sessionId);
        if (!existing) {
          sendJson(res, 404, {
            jsonrpc: '2.0',
            error: { code: -32001, message: 'MCP session not found' },
            id: null
          });
          return;
        }
        if (existing.principal.tokenId !== principal.tokenId) {
          sendJson(res, 403, {
            jsonrpc: '2.0',
            error: { code: -32003, message: 'Forbidden: session belongs to a different token' },
            id: null
          });
          return;
        }

        existing.lastActiveAt = Date.now();
        await existing.transport.handleRequest(req, res);
        if (method === 'DELETE') {
          sessions.delete(sessionId);
        }
        return;
      }

      res.writeHead(405, { Allow: 'GET, POST, DELETE' });
      res.end();
    },

    async dispose(): Promise<void> {
      clearInterval(sweepTimer);
      const entries = Array.from(sessions.values());
      sessions.clear();
      await Promise.all(
        entries.map(async (entry) => {
          await entry.transport.close().catch(() => {});
          await entry.server.close().catch(() => {});
        })
      );
    },

    getActiveSessionCount(): number {
      return sessions.size;
    }
  };
}
