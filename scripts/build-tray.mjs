import { spawnSync } from 'node:child_process';
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = join(root, 'tray', 'target');
const output = join(root, 'dist', 'tray');
const windows = process.platform === 'win32';
if (!windows && process.platform !== 'darwin') throw new Error('Build the menu on Windows or macOS');

function run(executable, args) {
  const result = spawnSync(executable, args, { cwd: root, stdio: 'inherit', windowsHide: true, shell: false });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(executable + ' failed');
}

run('cargo', ['build', '--locked', '--release', '--manifest-path', 'tray/Cargo.toml', '--target-dir', target]);
await mkdir(output, { recursive: true });
if (windows) {
  await copyFile(join(target, 'release', 'browsergator-tray.exe'), join(output, 'Browsergator.exe'));
} else {
  const app = join(output, 'Browsergator.app');
  const contents = join(app, 'Contents');
  await mkdir(join(contents, 'MacOS'), { recursive: true });
  await copyFile(join(root, 'tray', 'Info.plist'), join(contents, 'Info.plist'));
  await copyFile(join(target, 'release', 'browsergator-tray'), join(contents, 'MacOS', 'browsergator-tray'));
  run('/usr/bin/codesign', ['--force', '--sign', '-', app]);
  run('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, join(output, 'Browsergator-macOS.zip')]);
}
