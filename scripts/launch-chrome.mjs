#!/usr/bin/env node
// Start only the configured, existing agent profile. Build the gateway once before installation.
import { fileURLToPath } from 'node:url';
import { ensureChrome, portFromBrowserUrl } from '../dist/cdp/launch-chrome.js';
import { loadDotenv } from '../dist/core/dotenv.js';

loadDotenv(fileURLToPath(new URL('../.env', import.meta.url)));
const env = process.env;
const port = Number(env.BROWSERGATOR_CHROME_PORT ?? portFromBrowserUrl(env.BROWSER_GATEWAY_BROWSER_URL ?? ''));
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid Chrome debug port');
const host = new URL(env.BROWSER_GATEWAY_BROWSER_URL ?? 'http://127.0.0.1:9222').hostname.replace(/^\[|\]$/g, '');
if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('Chrome debug address must be loopback');
const ready = await ensureChrome({
  host,
  port,
  interactive: process.argv.includes('--interactive'),
  bin: env.BROWSER_GATEWAY_CHROME_BIN ?? env.BROWSERGATOR_CHROME_BIN,
  profileDir: env.BROWSER_GATEWAY_CHROME_PROFILE ?? env.BROWSERGATOR_CHROME_PROFILE,
  headless: process.argv.includes('--headless') || ['1','true'].includes(
    env.BROWSER_GATEWAY_CHROME_HEADLESS ?? env.BROWSERGATOR_CHROME_HEADLESS ?? '')
});
if (!ready) process.exitCode = 1;
