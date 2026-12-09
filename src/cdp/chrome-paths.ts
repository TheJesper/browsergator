import { existsSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';

export function resolveChrome(explicitBin?: string): string | undefined {
  const envBin = explicitBin ?? process.env['BROWSERGATOR_CHROME_BIN'];
  if (envBin) return existsSync(envBin) ? envBin : undefined;

  const os = platform();
  const candidates: string[] = [];
  if (os === 'win32') {
    const pf = process.env['ProgramFiles'];
    const pfx86 = process.env['ProgramFiles(x86)'];
    const local = process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local');
    candidates.push(
      ...[pf, pfx86, local].filter((dir): dir is string => Boolean(dir))
        .map(dir => join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    );
  } else if (os === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium'
    );
  }
  return candidates.find((p) => existsSync(p));
}
