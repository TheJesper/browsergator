import { VERSION } from '../version.js';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { Request, Response, NextFunction, Express } from 'express';

import type { GatewayConfig } from '../config.js';
import type { BrowserGateway } from '../gateway.js';
import { log } from '../core/logger.js';
import { createMcpServer, type GatewayControl, type SessionReference } from '../mcp/server.js';

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  reference: SessionReference;
  lastUsed: number;
  active: number;
}

export class GatewayHttpServer {
  readonly app: Express;
  private readonly sessions = new Map<string, SessionEntry>();
  private server?: Server;
  private initializing = 0;
  private lastMcpRequestAt?: string;
  private sweep?: NodeJS.Timeout;

  constructor(
    private readonly gateway: BrowserGateway,
    private readonly config: GatewayConfig,
    private readonly control?: GatewayControl & { startBrowser?: () => Promise<boolean> },
    private readonly sessionLimits = { maximum: 128, idleMs: 30 * 60_000 }
  ) {
    this.app = createMcpExpressApp({ host: config.host });
    this.configureRoutes();
  }

  async listen(port = this.config.port): Promise<{ host: string; port: number }> {
    if (this.server) throw new Error('HTTP server is already listening');
    this.server = createServer(this.app);
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, this.config.host, () => resolve());
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('HTTP server has no TCP address');
    this.sweep = setInterval(() => {
      for (const [id, entry] of this.sessions) {
        if (entry.active === 0 && Date.now() - entry.lastUsed >= this.sessionLimits.idleMs) {
          this.sessions.delete(id);
          void entry.transport.close().catch(() => undefined);
        }
      }
    }, Math.min(60_000, this.sessionLimits.idleMs));
    this.sweep.unref();
    return { host: this.config.host, port: address.port };
  }

  async close(): Promise<void> {
    clearInterval(this.sweep);
    for (const [clientSessionId, entry] of this.sessions) {
      await entry.transport.close().catch(() => undefined);
      await this.gateway.releaseClientSession(clientSessionId);
    }
    this.sessions.clear();
    if (!this.server) return;
    const server = this.server;
    this.server = undefined;
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }

  private configureRoutes(): void {
    this.app.use(originValidation);
    this.app.get('/healthz', (_req, res) => {
      res.json({ status: 'ok', service: 'browser-gateway', version: VERSION,
        browserConnected: this.gateway.driver.status().connected, manualBrowserStart: Boolean(this.control?.startBrowser) });
    });
    this.app.post('/control/browser/start', this.authenticate, async (req, res) => {
      if (req.body?.confirm !== true) { res.status(400).json({ error: 'confirmation_required' }); return; }
      if (!this.control?.startBrowser) { res.status(503).json({ error: 'start_unavailable' }); return; }
      try {
        const connected = await this.control.startBrowser();
        res.status(connected ? 200 : 503).json({ connected });
      } catch {
        res.status(503).json({ connected: false });
      }
    });
    this.app.get('/readyz', (_req, res) => {
      const connected = this.gateway.driver.status().connected;
      res.status(connected ? 200 : 503).json({ status: connected ? 'ready' : 'not_ready' });
    });
    this.app.get('/status', this.authenticate, (_req, res) => {
      res.json({ ...this.gateway.status(), sessions: this.sessions.size, lastMcpRequestAt: this.lastMcpRequestAt ?? null });
    });
    this.app.post('/mcp', this.authenticate, (req, res) => void this.handlePost(req, res));
    this.app.get('/mcp', this.authenticate, (req, res) => void this.handleExisting(req, res));
    this.app.delete('/mcp', this.authenticate, (req, res) => void this.handleDelete(req, res));
  }

  private readonly authenticate = (req: Request, res: Response, next: NextFunction): void => {
    const actual = req.header('authorization') ?? '';
    const expected = `Bearer ${this.config.token}`;
    const actualBytes = Buffer.from(actual);
    const expectedBytes = Buffer.from(expected);
    if (
      actualBytes.length !== expectedBytes.length ||
      !timingSafeEqual(actualBytes, expectedBytes)
    ) {
      log('warn', 'Gateway authentication failed', { reason: actual ? 'invalid_bearer' : 'missing_bearer' });
      res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Valid bearer token required' } });
      return;
    }
    next();
  };

  private async handlePost(req: Request, res: Response): Promise<void> {
    try {
      const sessionId = headerValue(req, 'mcp-session-id');
      if (sessionId) {
        const existing = this.sessions.get(sessionId);
        if (existing) {
          this.trackRequest(existing, res);
          this.lastMcpRequestAt = new Date().toISOString();
          await existing.transport.handleRequest(req, res, req.body);
          return;
        }
        // Unknown session id. This is the #1 cause of "-32001 Session not found": the gateway
        // process restarted (or the transport was closed) so this in-memory map no longer knows
        // the id the client is replaying. HARDENING: instead of a dead-end 404, recover.
        //  - If this is an initialize request, fall through to the init path below and mint a
        //    fresh session transparently -- the client reconnects without ever seeing an error.
        //  - Otherwise, tell the client the session is gone with the protocol's own signal so it
        //    re-initializes, rather than a bare 404 that just looks broken.
        if (!isInitializeRequest(req.body)) {
          log('debug', 'Unknown MCP session; client must re-initialize');
          res
            .status(404)
            .setHeader('mcp-session-id', '')
            .json(jsonRpcError(-32001, 'Session expired -- please re-initialize'));
          return;
        }
        // initialize with a stale id -> drop the stale id and create a new session below.
      }
      if (!isInitializeRequest(req.body)) {
        res.status(400).json(jsonRpcError(-32000, 'Initialization or valid session ID required'));
        return;
      }

      if (this.sessions.size + this.initializing >= this.sessionLimits.maximum) {
        res.status(503).setHeader('Retry-After', '5').json(jsonRpcError(-32000, 'MCP session limit reached'));
        return;
      }
      this.initializing++;
      try {
        const reference: SessionReference = { clientSessionId: 'initializing' };
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => {
            reference.clientSessionId = id;
            this.sessions.set(id, { transport, reference, lastUsed: Date.now(), active: 0 });
          }
        });
        transport.onclose = () => {
          const id = transport.sessionId;
          if (!id) return;
          this.sessions.delete(id);
          void this.gateway.releaseClientSession(id).catch((error) =>
            log('error', 'Failed to release leases for closed MCP client session', {
              clientSessionId: id,
              error
            })
          );
        };
        const server = createMcpServer(this.gateway, reference, this.control);
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } finally { this.initializing--; }
    } catch (error) {
      this.handleHttpError(res, error);
    }
  }

  private trackRequest(entry: SessionEntry, res: Response): void {
    entry.active++;
    entry.lastUsed = Date.now();
    const done = () => {
      res.off('finish', done);
      res.off('close', done);
      entry.active--;
      entry.lastUsed = Date.now();
    };
    res.once('finish', done);
    res.once('close', done);
  }

  private async handleExisting(req: Request, res: Response): Promise<void> {
    try {
      const sessionId = headerValue(req, 'mcp-session-id');
      const entry = sessionId ? this.sessions.get(sessionId) : undefined;
      if (!sessionId || !entry) {
        res.status(sessionId ? 404 : 400).send('Invalid or missing session ID');
        return;
      }
      req.socket.setKeepAlive(true, 30_000);
      this.trackRequest(entry, res);
      await entry.transport.handleRequest(req, res);
    } catch (error) {
      this.handleHttpError(res, error);
    }
  }

  private async handleDelete(req: Request, res: Response): Promise<void> {
    const sessionId = headerValue(req, 'mcp-session-id');
    const entry = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!sessionId || !entry) {
      res.status(sessionId ? 404 : 400).send('Invalid or missing session ID');
      return;
    }
    try {
      await entry.transport.handleRequest(req, res);
      this.sessions.delete(sessionId);
      await this.gateway.releaseClientSession(sessionId);
    } catch (error) {
      this.handleHttpError(res, error);
    }
  }

  private handleHttpError(res: Response, error: unknown): void {
    log('error', 'MCP HTTP handler failed', { error });
    if (!res.headersSent) res.status(500).json(jsonRpcError(-32603, 'Internal server error'));
  }
}

function originValidation(req: Request, res: Response, next: NextFunction): void {
  const origin = req.header('origin');
  if (!origin) {
    next();
    return;
  }
  try {
    const hostname = new URL(origin).hostname.toLowerCase();
    if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname)) throw new Error('not loopback');
    next();
  } catch {
    res.status(403).json({ error: { code: 'AUTH_REQUIRED', message: 'Origin is not allowed' } });
  }
}

function headerValue(req: Request, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function jsonRpcError(code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', error: { code, message }, id: null };
}
