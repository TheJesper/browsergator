import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const launcherSource = resolve(process.cwd(), 'scripts', 'run-gateway.mjs');
const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** Create an isolated fake project root with the launcher copied into scripts/. */
function makeTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'bg-launcher-'));
  tempRoots.push(root);
  mkdirSync(join(root, 'scripts'), { recursive: true });
  copyFileSync(launcherSource, join(root, 'scripts', 'run-gateway.mjs'));
  return root;
}

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runLauncher(root: string): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [join(root, 'scripts', 'run-gateway.mjs')], {
      cwd: root,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('exit', (code) => resolvePromise({ code, stdout, stderr }));
  });
}

describe('run-gateway launcher', () => {
  it.skipIf(process.platform !== 'win32')('waits for a late release path and propagates the hidden child exit code', async () => {
    const root = makeTempRoot();
    const launcher = join(root, 'late launcher.mjs');
    const scriptHost = join(process.env['SystemRoot']!, 'System32', 'cscript.exe');
    const completion = new Promise<number | null>((resolve, reject) => {
      const child = spawn(scriptHost, ['//B', '//NoLogo', join(process.cwd(), 'scripts', 'hidden-launch.vbs'), launcher], {
        windowsHide: true, stdio: 'ignore', env: { ...process.env, BROWSERGATOR_NODE: process.execPath }
      });
      child.once('error', reject);
      child.once('exit', resolve);
    });
    await new Promise(resolve => setTimeout(resolve, 350));
    writeFileSync(launcher, 'process.exit(37)');
    expect(await completion).toBe(37);
  }, 20_000);

  it('recovers a crashed gateway child and stops on a clean exit', async () => {
    const root = makeTempRoot();
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'dist', 'index.js'), [
      "const fs = require('node:fs');",
      "if (!fs.existsSync('started')) { fs.writeFileSync('started', 'once'); process.exit(1); }",
      "console.log('recovered');"
    ].join('\n'));
    const result = await runLauncher(root);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('recovered');
    expect(result.stderr.match(/retry in/g)).toHaveLength(1);
  }, 15_000);

  it('should exit non-zero with a build hint when dist/index.js is missing', async () => {
    const root = makeTempRoot();

    const result = await runLauncher(root);

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('Build first: npm run build');
  }, 15_000);

  it('should create the data directory before failing on a missing build', async () => {
    const root = makeTempRoot();
    expect(existsSync(join(root, '.data'))).toBe(false);

    await runLauncher(root);

    expect(existsSync(join(root, '.data'))).toBe(true);
  }, 15_000);
});
