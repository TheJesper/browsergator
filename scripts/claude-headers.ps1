# Claude Code consumes stdout as JSON. Keep diagnostics on stderr.
$ErrorActionPreference = 'Stop'

if ($env:CLAUDE_CODE_MCP_SERVER_URL -cne 'http://127.0.0.1:8788/mcp') {
    [Console]::Error.WriteLine('Browsergator headers require the configured loopback MCP endpoint.')
    exit 1
}

$token = Get-ItemPropertyValue -LiteralPath 'HKCU:\Environment' -Name 'BROWSER_GATEWAY_TOKEN' -ErrorAction SilentlyContinue
if ([string]::IsNullOrWhiteSpace($token) -or $token -match '[\r\n]') {
    [Console]::Error.WriteLine('Set BROWSER_GATEWAY_TOKEN in the Windows user environment, then reconnect browser-gateway.')
    exit 1
}

@{ Authorization = "Bearer $token" } | ConvertTo-Json -Compress
