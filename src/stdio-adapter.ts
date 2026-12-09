import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { VERSION } from './version.js';
import { pathToFileURL } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const ADAPTER_INSTRUCTIONS =
  'Transport-only bridge to the shared Browser Gateway. Pass explicit pageId, agentId, taskId, and leaseOwnerId on every applicable call. MCP client sessions are transport lifecycles, not agent identities. This adapter never starts, owns, or connects directly to Chrome.';

export interface StdioAdapterOptions {
  endpoint: URL;
  token: string;
  tokenFile?: string;
}

export async function runStdioAdapter(options = optionsFromEnvironment()): Promise<void> {
  assertLoopbackHttp(options.endpoint);
  if (options.tokenFile && !isAbsolute(options.tokenFile)) throw new Error('BROWSER_GATEWAY_TOKEN_FILE must be absolute');

  // Reconnect only on demand. A lost reply can mean Chrome already performed the action.
  let current: Client | undefined;
  let opening: Promise<Client> | undefined;
  let closing = false;
  let failures = 0;
  let nextAttempt = 0;
  function backoff() {
    failures++;
    const base = failures >= 5 ? 60000 : 250 * 2 ** (failures - 1);
    nextAttempt = Date.now() + Math.ceil(base * (0.75 + Math.random() / 4));
  }
  async function connect() {
    if (closing) throw new Error('Adapter is closing');
    if (current) return current;
    if (opening) return opening;
    opening = (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const delay = Math.max(0, nextAttempt - Date.now());
        if (delay > 2000) throw new Error(`Gateway recovery probe available in ${Math.ceil(delay / 1000)} seconds`);
        if (delay) await sleep(delay);
        if (closing) throw new Error('Adapter is closing');
        const token = options.tokenFile ? await readTokenFile(options.tokenFile) : options.token;
        if (!token || /[\r\n]/.test(token)) throw new Error('Configure BROWSER_GATEWAY_TOKEN or BROWSER_GATEWAY_TOKEN_FILE');
        const client = new Client({ name: 'browser-gateway-stdio-adapter', version: VERSION });
        const transport = new StreamableHTTPClientTransport(options.endpoint, {
          requestInit: { redirect: 'error', headers: { Authorization: `Bearer ${token}` } },
          reconnectionOptions: { initialReconnectionDelay: 500, maxReconnectionDelay: 4000,
            reconnectionDelayGrowFactor: 2, maxRetries: 2 }
        });
        try {
          await client.connect(transport, { timeout: 5000 });
          if (closing) throw new Error('Adapter is closing');
          current = client;
          return client;
        } catch (error) {
          backoff();
          await client.close().catch(() => undefined);
          if (error instanceof StreamableHTTPError && (error.code === 401 || error.code === 403)) {
            throw new Error('Gateway rejected credentials; refresh the configured token', { cause: error });
          }
          if (attempt === 2 || closing) throw new Error('Gateway handshake failed after bounded recovery', { cause: error });
        }
      }
      throw new Error('Gateway unavailable');
    })().finally(() => { opening = undefined; });
    return opening;
  }

  async function forward<T>(call: (client: Client) => Promise<T>, replaySafe: boolean): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const client = await connect();
      try {
        const value = await call(client);
        if (client === current) failures = 0;
        return value;
      } catch (error) {
        const http = error instanceof StreamableHTTPError ? error.code : undefined;
        if (http !== undefined && http >= 400 && http < 500 && http !== 404 && http !== 401) throw error;
        if (client === current) {
          current = undefined;
          backoff();
          await client.close().catch(() => undefined);
        }
        if (http === 401 && !options.tokenFile) throw new Error('Gateway rejected credentials; refresh the configured token', { cause: error });
        if (replaySafe && attempt === 0) continue;
        throw new Error(http === 404 ? 'Gateway session expired; reconnect on the next request'
          : replaySafe ? 'Gateway read failed after recovery'
          : 'Outcome unknown; inspect the operation receipt before retrying', { cause: error });
      }
    }
  }

  const server = new Server(
    { name: 'browser-gateway-stdio-adapter', version: VERSION },
    { capabilities: { tools: {} }, instructions: ADAPTER_INSTRUCTIONS }
  );
  server.setRequestHandler(ListToolsRequestSchema, request => forward(client => client.listTools(request.params), true));
  const replaySafeTools = new Set(['list_tabs', 'get_operation_receipt', 'verify_page']);
  server.setRequestHandler(CallToolRequestSchema, request =>
    forward(client => client.callTool(request.params), replaySafeTools.has(request.params.name)));

  const closeUpstreamOnce = async () => {
    if (closing) return;
    closing = true;
    const client = current;
    current = undefined;
    if (client) {
      const transport = client.transport as StreamableHTTPClientTransport | undefined;
      await transport?.terminateSession().catch(() => undefined);
      await client.close().catch(() => undefined);
    }
  };
  server.onclose = () => { void closeUpstreamOnce(); };

  const stdio = new StdioServerTransport();
  const shutdown = async (): Promise<void> => {
    await server.close().catch(() => undefined);
    await closeUpstreamOnce();
    // On Node 24 / Windows, letting the event loop drain the SSE keep-alive
    // handle can trip a libuv assertion. Exit deterministically once the
    // transports are closed.
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  await server.connect(stdio);
}

function optionsFromEnvironment(): StdioAdapterOptions {
  return {
    endpoint: new URL(process.env['BROWSER_GATEWAY_URL'] ?? 'http://127.0.0.1:8788/mcp'),
    token: process.env['BROWSER_GATEWAY_TOKEN'] ?? '',
    tokenFile: process.env['BROWSER_GATEWAY_TOKEN_FILE']
  };
}

async function readTokenFile(path: string): Promise<string> {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 4096) throw new Error('Expected a small token file');
    if (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())) {
      throw new Error('Token file must belong to this user with mode 0600 or 0400');
    }
    return (await file.readFile('utf8')).trim();
  } finally { await file.close(); }
}

function assertLoopbackHttp(endpoint: URL): void {
  const host = endpoint.hostname.toLowerCase();
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) {
    throw new Error('BROWSER_GATEWAY_URL must be a loopback HTTP URL');
  }
  if (endpoint.pathname !== '/mcp') throw new Error('BROWSER_GATEWAY_URL must target the /mcp endpoint');
}

function writeError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[browser-gateway-stdio-adapter] ${message}\n`);
}

const entrypoint = process.argv[1] ? pathToFileURL(process.argv[1]).href : undefined;
if (entrypoint === import.meta.url) {
  runStdioAdapter().catch((error) => {
    writeError(error);
    process.exitCode = 1;
  });
}
