// Auto-launch the DEDICATED agent Chrome that the gateway owns and proxies to.
//
// The gateway is a session-OWNING singleton: it does not assume a debuggable Chrome
// already exists — it starts its own, with an isolated profile and remote debugging on
// a loopback port, and never touches the user's normal browser/profile. Chrome 136+
// (March 2025) ignores --remote-debugging-port on the default profile, so an isolated
// --user-data-dir is mandatory.
//
// This is the reusable, server-side counterpart of scripts/launch-chrome.mjs so the
// driver can ensure its own Chrome on connect and after a crash (self-healing).

import { createConnection } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { resolveChrome } from './chrome-paths.js';
export { resolveChrome } from './chrome-paths.js';
import { log } from '../core/logger.js';

export interface ChromeLaunchOptions {
  /** Debug port to open. Parsed from the gateway's browserUrl. */
  port: number;
  /** Loopback host. Always 127.0.0.1 in practice. */
  host?: string;
  /** Explicit Chrome/Edge/Chromium binary. Falls back to OS auto-detection. */
  bin?: string;
  /** Isolated user-data-dir. Defaults to ~/.cache/browsergator/chrome-profile. */
  profileDir?: string;
  /** Opt-in headless (e.g. CI). Default is a visible window you can log into. */
  headless?: boolean;
  /** How long to wait for the debug port to come up before giving up (ms). */
  readyTimeoutMs?: number;
}

const DEFAULT_HOST = '127.0.0.1';

/** Single-flight guard: never spawn two Chromes when concurrent reconnects race. */
let launchedChrome: ChildProcess | undefined;
let earliestLaunch = 0;
let launchInFlight: Promise<boolean> | undefined;

export function defaultProfileDir(): string {
  return process.env['BROWSERGATOR_CHROME_PROFILE'] ?? join(homedir(), '.cache', 'browsergator', 'chrome-profile');
}

export async function debugPortAlive(host: string, port: number, timeoutMs = 1_500): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`http://${host}:${port}/json/version`, { signal: controller.signal });
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

/**
 * Ensure a debuggable agent Chrome is up on the given port. Idempotent and
 * single-flight: if the port already answers, returns immediately; if a launch
 * is already in progress, awaits it rather than starting a second browser.
 * Returns true when the debug port is confirmed alive.
 */
export async function ensureChrome(options: ChromeLaunchOptions): Promise<boolean> {
  const host = options.host ?? DEFAULT_HOST;
  const { port } = options;

  if (await debugPortAlive(host, port)) return true;
  if (launchInFlight) return launchInFlight;

  launchInFlight = launchChrome({ ...options, host }).finally(() => {
    launchInFlight = undefined;
  });
  return launchInFlight;
}

async function launchChrome(options: Required<Pick<ChromeLaunchOptions, 'port' | 'host'>> & ChromeLaunchOptions): Promise<boolean> {
  const { host, port } = options;
  // A listener that accepts TCP but fails /json/version may be wedged or still starting.
  // Leave the process alone and let the existing reconnect circuit probe later.
  const occupied = await new Promise<boolean>(resolve => {
    const socket = createConnection({ host, port });
    const finish = (value: boolean) => { socket.destroy(); resolve(value); };
    socket.once('connect', () => finish(true));
    socket.once('error', (err: NodeJS.ErrnoException) => finish(err.code !== 'ECONNREFUSED'));
    socket.setTimeout(1500, () => finish(true));
  });
  if (occupied || launchedChrome) return false;
  const chrome = resolveChrome(options.bin);
  if (!chrome) {
    log('error', 'Could not find Chrome/Chromium/Edge to auto-launch', {
      hint: 'set BROWSERGATOR_CHROME_BIN to the executable path'
    });
    return false;
  }

  const profileDir = options.profileDir ?? defaultProfileDir();
  if (!existsSync(join(profileDir, 'Local State'))) {
    log('error', 'Dedicated Chrome profile is unavailable; check the configured profile and volume');
    return false;
  }

  const headless = options.headless ?? process.env['BROWSERGATOR_CHROME_HEADLESS'] === '1';
  const args = chromeArguments(host, port, profileDir, headless);
  if (Date.now() < earliestLaunch) return false;
  earliestLaunch = Date.now() + 60_000;
  const child = spawn(chrome, args, { detached: true, stdio: 'ignore', windowsHide: true });
  launchedChrome = child;
  child.once('close', () => { if (launchedChrome === child) launchedChrome = undefined; });
  const launched = await new Promise<boolean>(resolve => {
    child.once('spawn', () => resolve(true));
    child.once('error', () => resolve(false));
  });
  if (!launched) return false;
  child.unref();
  log('info', 'Started dedicated Chrome', { port, headless });
  const deadline = Date.now() + (options.readyTimeoutMs ?? 15_000);
  while (Date.now() < deadline) {
    if (await debugPortAlive(host, port)) return true;
    await new Promise(r => setTimeout(r, 300));
  }
  return false;
}

export function chromeArguments(host: string, port: number, profileDir: string, headless: boolean): string[] {
  return [
    `--remote-debugging-port=${port}`,
    `--remote-debugging-address=${host}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    '--hide-crash-restore-bubble',
    ...(headless ? ['--headless=new'] : ['--start-minimized'])
  ];
}

/** Parse the debug port out of the gateway's browserUrl (default 9222). */
export function portFromBrowserUrl(browserUrl: string): number {
  try {
    const parsed = new URL(browserUrl);
    if (parsed.port) return Number(parsed.port);
  } catch {
    /* fall through */
  }
  return 9222;
}
