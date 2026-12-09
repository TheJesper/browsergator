import { join } from 'node:path';

import { loadConfig, resolveSiteAuth } from './config.js';
import { GatewayError } from './errors.js';
import { IdempotencyStore } from './core/idempotency-store.js';
import { JsonlAuditLog } from './core/audit-log.js';
import { loadDotenv } from './core/dotenv.js';
import { log } from './core/logger.js';
import { SingletonLock } from './core/singleton-lock.js';
import { WebSocketCdpDriver } from './cdp/websocket-cdp-driver.js';
import { BrowserGateway } from './gateway.js';
import { GatewayHttpServer } from './http/server.js';

async function main(): Promise<void> {
  // Load .env (if present) before reading config. Existing env vars always win.
  loadDotenv();
  const config = loadConfig();
  const lock = new SingletonLock(join(config.dataDir, 'gateway.lock'));
  await lock.acquire();

  const audit = new JsonlAuditLog(join(config.dataDir, 'audit.jsonl'));
  await audit.initialize();
  const siteAuth = resolveSiteAuth(config.siteAuth);
  const driver = new WebSocketCdpDriver(config.browserUrl, 15_000, {
    enabled: config.autoLaunchChrome,
    host: new URL(config.browserUrl).hostname.replace(/^\[|\]$/g, ''),
    ...(config.chromeBin ? { bin: config.chromeBin } : {}),
    ...(config.chromeProfile ? { profileDir: config.chromeProfile } : {}),
    headless: config.chromeHeadless
  }, 10_000, siteAuth);
  if (siteAuth.length) log('info', 'Site auth enabled', { origins: siteAuth.map((rule) => rule.origin) });
  const gateway = new BrowserGateway(config, driver, audit,
    new IdempotencyStore(undefined, undefined, Date.now, join(config.dataDir, 'receipts.sqlite')));
  let shuttingDown = false;
  let restartRequested = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('info', 'Browser Gateway shutting down', { signal });
    await http.close().catch((error) => log('error', 'HTTP shutdown failed', { error }));
    await gateway.stop().catch((error) => log('error', 'Gateway shutdown failed', { error }));
    await lock.release().catch((error) => log('error', 'Singleton lock release failed', { error }));
  };

  const requestRestart = async (context: { agentId: string; taskId: string }, reason?: string) => {
    if (process.env['BROWSER_GATEWAY_SUPERVISED'] !== '1') {
      throw new GatewayError('RESTART_NOT_AVAILABLE', 'Gateway restart requires the run-gateway supervisor');
    }
    if (!restartRequested) {
      restartRequested = true;
      log('warn', 'Gateway restart approved by MCP caller', {
        agentId: context.agentId,
        taskId: context.taskId,
        ...(reason ? { reason } : {})
      });
      setTimeout(() => void shutdown('MCP restart').finally(() => process.exit(75)), 300).unref();
    }
    return {
      accepted: true as const,
      message: 'Gateway restart accepted. Chrome/CDP will remain untouched; the supervisor will reconnect this process to the same browser.'
    };
  };

  const http = new GatewayHttpServer(gateway, config, { requestRestart, startBrowser: () => driver.requestBrowserStart() });

  process.once('SIGINT', () => void shutdown('SIGINT').finally(() => process.exit(0)));
  process.once('SIGTERM', () => void shutdown('SIGTERM').finally(() => process.exit(0)));
  process.once('uncaughtException', (error) => {
    log('error', 'Uncaught exception', { error });
    void shutdown('uncaughtException').finally(() => process.exit(1));
  });
  process.once('unhandledRejection', (error) => {
    log('error', 'Unhandled rejection', { error });
    void shutdown('unhandledRejection').finally(() => process.exit(1));
  });

  const address = await http.listen();
  await gateway.start();
  log('info', 'Browser Gateway listening', {
    endpoint: `http://${address.host}:${address.port}/mcp`,
    browserConnected: driver.status().connected
  });
}

main().catch((error) => {
  log('error', 'Browser Gateway failed to start', { error });
  const competing = (error as NodeJS.ErrnoException)?.code === 'EADDRINUSE' ||
    (error instanceof Error && error.message.includes('already running with PID'));
  process.exitCode = competing || (error instanceof GatewayError && error.code === 'INVALID_CONFIG') ? 78 : 1;
});
