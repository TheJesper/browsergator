/** Standalone loopback MCP exercise. No Chrome, login, tokens from the host, or paid calls. */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlAuditLog } from '../src/core/audit-log.js';
import { IdempotencyStore } from '../src/core/idempotency-store.js';
import { createHistogram, performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { BrowserGateway } from '../src/gateway.js';
import { GatewayHttpServer } from '../src/http/server.js';
import { MockBrowserDriver, mockTab } from '../test/helpers/mock-browser-driver.js';
import { testConfig } from '../test/helpers/config.js';

const seconds = Number(process.argv[2] ?? 600);
if (!Number.isFinite(seconds) || seconds < 1) throw Error('Expected positive duration in seconds');
const count = 30;
const config = testConfig();
const driver = new MockBrowserDriver(Array.from({length: count}, (_, i) => mockTab('page-' + i)));
driver.navigationDelayMs = 5;
const data = await mkdtemp(join(tmpdir(), 'bg-soak-'));
const journalPath = join(data, 'receipts.sqlite');
const audit = new JsonlAuditLog(join(data, 'audit.jsonl'));
await audit.initialize();
const receipts = new IdempotencyStore(undefined, undefined, Date.now, journalPath);
const gateway = new BrowserGateway(config, driver, audit, receipts);
const http = new GatewayHttpServer(gateway, config);
const clients: Client[] = [];
const latency = createHistogram();
let failures = 0;
await gateway.start();
try {
  const { port } = await http.listen(0);
  await Promise.all(Array.from({ length: count }, async (_, i) => {
    const client = new Client({ name: 'soak-' + i, version: '1' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + port + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + config.token } }
    }));
  }));
  const start = performance.now();
  const baseline = process.memoryUsage();
  let peakRss = baseline.rss;
  let peakHeap = baseline.heapUsed;
  let rounds = 0;
  while (performance.now() - start < seconds * 1000) {
    await Promise.all(clients.map(async (client, i) => {
      const t = performance.now();
      const pageId = 'page-' + i;
      const call = rounds % 4 === 0
        ? { name: 'navigate', arguments: { pageId, url: 'https://example.test/', agentId: 'agent-' + i,
          leaseOwnerId: 'owner-' + i, taskId: 'soak', idempotencyKey: 'navigation-' + rounds } }
        : { name: 'snapshot', arguments: { pageId, maxNodes: 10 } };
      try {
        const result = await client.callTool(call);
        if (result.isError || (result.structuredContent as { pageId?: string } | undefined)?.pageId !== pageId) failures++;
      } catch { failures++; }
      latency.record(Math.max(1, Math.round(1000 * (performance.now() - t))));
    }));
    // The test double collects arguments for unit tests. Do not benchmark fixture history.
    driver.navigationOrder.length = 0;
    driver.responseBodies.clear();
    const mem = process.memoryUsage();
    peakRss = Math.max(peakRss, mem.rss);
    peakHeap = Math.max(peakHeap, mem.heapUsed);
    rounds++;
    await sleep(250);
  }
  const lastNavigation = 'navigation-' + (Math.floor((rounds - 1) / 4) * 4);
  for (let i = 0; i < count; i++) {
    const receipt = gateway.operationReceipt('agent-' + i, 'soak', lastNavigation);
    if (receipt?.state !== 'accepted' || !receipt.finished) failures++;
  }
  console.log(JSON.stringify({ clients: count, receiptBytes: (await stat(journalPath)).size, seconds: (performance.now()-start)/1000, calls: latency.count,
    failures, p50Ms: latency.percentile(50)/1000, p95Ms: latency.percentile(95)/1000,
    p99Ms: latency.percentile(99)/1000, initialRss: baseline.rss, peakRss, peakHeap,
    final: process.memoryUsage(), maximumConcurrentNavigations: driver.maxActiveGlobal }));
  if (failures) process.exitCode = 1;
} finally {
  await Promise.allSettled(clients.map(c => c.close()));
  await http.close();
  await gateway.stop();
  await rm(data, { recursive: true, force: true });
}
