import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe.skipIf(process.platform !== 'win32')('Claude connection headers', () => {
  function runHelper(storedValue: string, url = 'http://127.0.0.1:8788/mcp') {
    // Replace the registry cmdlet in this child only. Never read or edit real credentials.
    return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      'function Get-ItemPropertyValue { return $env:TEST_REGISTRY_TOKEN }',
      '& ./scripts/claude-headers.ps1',
      'exit $LASTEXITCODE'
    ].join('\n')], {
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        BROWSER_GATEWAY_TOKEN: 'stale',
        TEST_REGISTRY_TOKEN: storedValue,
        CLAUDE_CODE_MCP_SERVER_URL: url
      }
    });
  }

  it('uses the stored value even with a stale process environment', () => {
    const result = runHelper('current');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ Authorization: 'Bearer current' });
    expect(result.stderr).toBe('');
  });

  it.each([
    ['', 'http://127.0.0.1:8788/mcp'],
    ['current', 'https://other.example/mcp']
  ])('fails closed for missing credentials or an unexpected URL', (token, url) => {
    const result = runHelper(token, url);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).not.toContain('Bearer current');
  });
});
