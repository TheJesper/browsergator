#!/usr/bin/env node
// Portable cross-platform launcher for the Browsergator gateway.
// Runs on any OS Node runs on. Resolves the Node interpreter from the current
// runtime (process.execPath), ensures the data directory exists, and spawns the
// gateway in the foreground so it lives with the terminal (Ctrl+C stops it).
// No hardcoded interpreter path, no shell string interpolation, no shell: true.

import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

// Dev mode runs the TypeScript entry via tsx; prod runs the compiled dist.
const dev = process.argv.includes('--dev') || process.env.BG_DEV === '1';
const entry = dev ? join(root, 'src', 'index.ts') : join(root, 'dist', 'index.js');

// Ensure the default data directory exists before starting (config default is
// <cwd>/.data). The gateway is launched with cwd = root, so this keeps parity.
mkdirSync(join(root, '.data'), { recursive: true });

if (!dev && !existsSync(entry)) {
  console.error(`[run-gateway] Missing ${entry}. Build first: npm run build`);
  process.exit(1);
}

// Interpreter: the Node that runs this launcher. Guaranteed present, portable,
// and free of PATH-lookup ambiguity across nvm/fnm/winget/Scoop/Homebrew.
const nodeBin = process.execPath;
// For --dev, use `--import tsx` (Node 22+) so a global tsx install is not required.
const args = dev ? ['--import', 'tsx', entry] : [entry];
let stopping = false;
let child;
let lastRestart = 0;
let failures = 0;
let retry;

const logDir = process.env.BROWSER_GATEWAY_LOG_DIR;
const files = [];
if (logDir) {
  const { RotatingFile } = await import('../dist/core/rotating-file.js');
  for (const name of ['service.stdout.log', 'service.stderr.log']) {
    const file = new RotatingFile(join(logDir, name));
    await file.initialize();
    files.push(file);
  }
}
const startChild = () => {
  retry = undefined;
  const startedAt = Date.now();
  child = spawn(nodeBin, args, {
    cwd: root,
    windowsHide: true,
    stdio: logDir ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env: { ...process.env, BROWSER_GATEWAY_SUPERVISED: '1' }
  });
  const writes = files.map((file, i) => {
    const sink = new Writable({ write(chunk, _encoding, done) {
      file.append(chunk).then(() => done(), done);
    } });
    const output = i === 0 ? child.stdout : child.stderr;
    output.pipe(sink);
    return finished(sink).catch(() => {
      // Continue draining the child if the log volume becomes unavailable.
      output.resume();
      console.error('[run-gateway] Service log unavailable');
    });
  });
  child.once('error', (error) => {
    console.error(`[run-gateway] Failed to start gateway: ${error.message}`);
    process.exit(1);
  });
  child.once('close', async (code, signal) => {
    await Promise.all(writes);
    if (stopping || (!signal && (code === 0 || code === 78))) {
      process.exit(signal ? 1 : code ?? 0);
      return;
    }
    if (Date.now() - startedAt >= 60000) failures = 0;
    const requested = !signal && code === 75;
    if (requested && Date.now() - lastRestart >= 30000) {
      lastRestart = Date.now();
      startChild();
      return;
    }
    failures = Math.min(failures + 1, 6);
    const base = failures >= 5 ? 60000 : 1000 * 2 ** (failures - 1);
    const delay = Math.ceil(base * (0.75 + Math.random() / 4));
    console.error(`[run-gateway] Gateway exited (${signal ?? code}); retry in ${delay}ms`);
    retry = setTimeout(startChild, delay);
  });
};

startChild();

const forward = (signal) => {
  stopping = true;
  if (retry) clearTimeout(retry);
  if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill(signal);
};
process.on('SIGINT', () => forward('SIGINT'));
process.on('SIGTERM', () => forward('SIGTERM'));
