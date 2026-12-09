// Shared by the operator launcher and gateway. Start only the configured, existing
// agent profile when explicitly requested or when unattended launch is enabled.

import { createConnection } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { stat, writeFile } from 'node:fs/promises';
import { SingletonLock } from '../core/singleton-lock.js';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { resolveChrome } from './chrome-paths.js';
export { resolveChrome } from './chrome-paths.js';
import { log } from '../core/logger.js';

export interface ChromeLaunchOptions {
  /** Debug port to open. Parsed from the gateway's browserUrl. */
  port: number;
  /** Loopback host. Brackets are added for IPv6 HTTP requests. */
  host?: string;
  /** Explicit Chrome/Edge/Chromium binary. Falls back to OS auto-detection. */
  bin?: string;
  /** Isolated user-data-dir. Defaults to ~/.cache/browsergator/chrome-profile. */
  profileDir?: string;
  /** Opt-in headless (e.g. CI). Default is a visible window you can log into. */
  headless?: boolean;
  /** Explicit interactive starts may open a minimized window. */
  interactive?: boolean;
  /** How long to wait for the debug port to come up before giving up (ms). */
  readyTimeoutMs?: number;
}

const DEFAULT_HOST = '127.0.0.1';

/** Single-flight guard: never spawn two Chromes when concurrent reconnects race. */
let launchedChrome: ChildProcess | undefined;
let launchInFlight: Promise<boolean> | undefined;

export function defaultProfileDir(): string {
  return process.env['BROWSERGATOR_CHROME_PROFILE'] ?? join(homedir(), '.cache', 'browsergator', 'chrome-profile');
}

export async function debugPortAlive(host: string, port: number, timeoutMs = 1_500): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`http://${host.includes(':') ? `[${host}]` : host}:${port}/json/version`, { signal: controller.signal });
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
  const args = chromeArguments(host, port, profileDir, headless, options.interactive);
  if (!await reserveChromeLaunch(profileDir)) return debugPortAlive(host, port);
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

/** Coordinate independent CLI, logon and gateway processes for the same profile. */
export async function reserveChromeLaunch(profileDir: string): Promise<boolean> {
  const marker = resolve(profileDir) + '.browsergator-launch';
  const lock = new SingletonLock(marker + '.lock');
  try {
    await lock.acquire();
  } catch {
    return false;
  }
  try {
    const last = await stat(marker).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (last && Date.now() - last.mtimeMs < 60_000) return false;
    await writeFile(marker, '', { mode: 0o600 });
    return true;
  } finally { await lock.release(); }
}

export function chromeArguments(host: string, port: number, profileDir: string, headless: boolean, interactive = false): string[] {
  return [
    `--remote-debugging-port=${port}`,
    `--remote-debugging-address=${host}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    '--hide-crash-restore-bubble',
    ...(headless ? ['--headless=new'] : [interactive ? '--start-minimized' : '--no-startup-window'])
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
