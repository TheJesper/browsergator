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
}

export async function runStdioAdapter(options = optionsFromEnvironment()): Promise<void> {
  assertLoopbackHttp(options.endpoint);
  if (!options.token) throw new Error('BROWSER_GATEWAY_TOKEN is required');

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
    if (Date.now() < nextAttempt) throw new Error('Gateway reconnect cooldown; try again shortly');
    opening = (async () => {
      const client = new Client({ name: 'browser-gateway-stdio-adapter', version: VERSION });
      const transport = new StreamableHTTPClientTransport(options.endpoint, {
        requestInit: { headers: { Authorization: `Bearer ${options.token}` } },
        reconnectionOptions: { initialReconnectionDelay: 500, maxReconnectionDelay: 4000,
          reconnectionDelayGrowFactor: 2, maxRetries: 2 }
      });
      try {
        await client.connect(transport, { timeout: 8000 });
        if (closing) throw new Error('Adapter is closing');
        current = client;
        return client;
      } catch {
        backoff();
        await client.close().catch(() => undefined);
        throw new Error('Gateway handshake failed; check readiness and credentials');
      }
    })().finally(() => { opening = undefined; });
    return opening;
  }

  async function forward<T>(call: (client: Client) => Promise<T>, mutationPossible: boolean) {
    const client = await connect();
    try {
      const value = await call(client);
      if (client === current) failures = 0;
      return value;
    } catch (error) {
      if (client === current) {
        current = undefined;
        backoff();
        await client.close().catch(() => undefined);
      }
      const expired = error instanceof StreamableHTTPError && error.code === 404;
      throw new Error(expired ? 'Gateway session expired; next request negotiates a fresh session'
        : mutationPossible ? 'Outcome unknown; inspect the operation receipt before retrying'
        : 'Gateway unavailable; next request negotiates a fresh session', { cause: error });
    }
  }

  const server = new Server(
    { name: 'browser-gateway-stdio-adapter', version: VERSION },
    { capabilities: { tools: {} }, instructions: ADAPTER_INSTRUCTIONS }
  );
  server.setRequestHandler(ListToolsRequestSchema, request => forward(client => client.listTools(request.params), false));
  server.setRequestHandler(CallToolRequestSchema, request => forward(client => client.callTool(request.params), true));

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
    token: process.env['BROWSER_GATEWAY_TOKEN'] ?? ''
  };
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
