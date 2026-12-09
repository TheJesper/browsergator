import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { BrowserGateway } from '../src/gateway.js';
import { MemoryAuditLog } from '../src/core/audit-log.js';
import { GatewayHttpServer } from '../src/http/server.js';
import { MockBrowserDriver, mockTab } from './helpers/mock-browser-driver.js';
import { testConfig } from './helpers/config.js';

describe('stateless stdio adapter', () => {
  const config = testConfig();
  let gateway: BrowserGateway;
  let http: GatewayHttpServer;
  let client: Client | undefined;
  let tokenDir: string;

  beforeEach(async () => {
    tokenDir = await mkdtemp(join(tmpdir(), 'bg-credentials-'));
    gateway = new BrowserGateway(
      config,
      new MockBrowserDriver([mockTab('p1')]),
      new MemoryAuditLog()
    );
    await gateway.start();
    http = new GatewayHttpServer(gateway, config);
  });

  afterEach(async () => {
    await client?.close().catch(() => undefined);
    await http.close();
    await gateway.stop();
    await rm(tokenDir, { recursive: true, force: true });
  });

  it('forwards stdio tool discovery and calls to the shared HTTP gateway', async () => {
    const address = await http.listen(0);
    const tokenPath = join(tokenDir, 'token');
    await writeFile(tokenPath, config.token, { mode: 0o600 });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/stdio-adapter.ts'],
      cwd: process.cwd(),
      env: {
        ...stringEnvironment(),
        BROWSER_GATEWAY_URL: `http://${address.host}:${address.port}/mcp`,
        BROWSER_GATEWAY_TOKEN_FILE: tokenPath,
        BROWSER_GATEWAY_TOKEN: 'obsolete-process-value'
      },
      stderr: 'pipe'
    });
    client = new Client({ name: 'stdio-adapter-test', version: '1.0.0' });
    await client.connect(transport);

    const tools = await client.listTools();
    expect(tools.tools.some((tool) => tool.name === 'navigate')).toBe(true);
    const result = await client.callTool({
      name: 'navigate',
      arguments: {
        pageId: 'p1',
        url: 'https://adapter.example/',
        agentId: 'adapter-agent',
        taskId: 'adapter-task',
        leaseOwnerId: 'adapter-owner'
      }
    });
    expect(result.isError).not.toBe(true);
    // Keep the downstream stdio client alive while the upstream forgets every session.
    await http.close();
    http = new GatewayHttpServer(gateway, config);
    await http.listen(address.port);
    const click = vi.spyOn(gateway.driver, 'click');
    const expired = await client.callTool({ name: 'click', arguments: {
      pageId:'p1', selector:'button', agentId:'a', taskId:'t', leaseOwnerId:'o'
    } }).catch(() => undefined);
    expect(expired?.isError ?? true).toBe(true);
    // The adapter waits out its own backoff; callers do not have to sleep.
    const recovered = await client.callTool({name:'list_tabs',arguments:{}});
    expect(recovered.isError).not.toBe(true);
    expect(click).not.toHaveBeenCalled();
    expect(recovered.structuredContent).toMatchObject({items:[{pageId:'p1'}]});
    const open = vi.spyOn(gateway.driver, 'openTab');
    await http.close();
    http = new GatewayHttpServer(gateway, config);
    await http.listen(address.port);
    const reads = await Promise.all(Array.from({ length: 10 }, () => client!.callTool({ name: 'list_tabs', arguments: {} })));
    expect(reads.every(r => !r.isError)).toBe(true);
    config.token = 'rotated-test-token-with-sufficient-length';
    await writeFile(tokenPath, config.token);
    expect((await client.callTool({ name: 'list_tabs', arguments: {} })).isError).not.toBe(true);
    expect(open).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  }, 20_000);
});

function stringEnvironment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  );
}
