// Exercise the packaged menu and its user lock against an isolated loopback fixture.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const windows = process.platform === 'win32';
if (!windows && process.platform !== 'darwin') throw new Error('Requires Windows or macOS');
const executable = fileURLToPath(new URL(windows ? '../dist/tray/Browsergator.exe' :
  '../dist/tray/Browsergator.app/Contents/MacOS/browsergator-tray', import.meta.url));
const dir = await mkdtemp(join(tmpdir(), 'browsergator-menu-'));
const calls = [];
const server = createServer((req, res) => {
  calls.push(req.method + ' ' + req.url);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ service: 'browser-gateway', status: 'ok', browserConnected: false, manualBrowserStart: true }));
});
const children = [];
try {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, [windows ? 'LOCALAPPDATA' : 'HOME']: dir,
    BROWSER_GATEWAY_URL: 'http://127.0.0.1:' + server.address().port + '/mcp' };
  delete env.BROWSER_GATEWAY_TOKEN;
  delete env.BROWSER_GATEWAY_TOKEN_FILE;
  function launch() {
    const child = spawn(executable, [], { env, windowsHide: true, shell: false, stdio: 'ignore' });
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    children.push({ child, closed });
    return { child, closed };
  }
  const first = launch();
  const deadline = Date.now() + 15_000;
  while (!calls.length && Date.now() < deadline && first.child.exitCode === null) await delay(50);
  assert.deepEqual(calls, ['GET /healthz'], 'First menu must start and read gateway health');
  const second = launch();
  const cancel = new AbortController();
  try {
    assert.equal(await Promise.race([second.closed, delay(8_000, 'timeout', { signal: cancel.signal })]), 0,
      'Second menu must exit when the first holds the user lock');
  } finally { cancel.abort(); }
  assert.equal(first.child.exitCode, null, 'Original menu must stay alive');
  assert.deepEqual(calls, ['GET /healthz']);
  console.log('Packaged native menu started, read health once and rejected a second instance.');
} finally {
  for (const { child, closed } of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed.catch(() => {});
  }
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
}
