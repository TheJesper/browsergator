# Browsergator

<p align="center">
  <img src="assets/brand/browsergator-mascot-256.png" alt="Browsergator pixel-art mascot" width="192">
</p>

Browsergator is a long-lived, client-neutral MCP service that lets many agents coordinate work against one dedicated browser over the Chrome DevTools Protocol (CDP). The stable MCP server ID remains `browser-gateway` for compatibility.

```text
Codex ───────┐
Claude ──────┼─ Streamable HTTP /mcp ─ Browsergator ─ one CDP WebSocket ─ agent Chrome
Gemini ──────┤
Copilot ─────┼─ stateless stdio adapter ┘
stdio client ┘
```

The gateway uses explicit Chrome target IDs as `pageId`, permits parallel work on different tabs, serializes mutations per tab with FIFO queues, and protects sensitive tabs with leases and policy. Reads normally bypass the mutation queue.

Tabs are created as individual tabs. Browsergator must never create a tab group or browser context implicitly; a client must request an explicit grouping feature when one is available. If no grouping request is present, leave Chrome's tab groups unchanged.

See the [Windows and macOS hardening and rollout record](docs/HARDENING-2026-12.md) for tested versions, coordination, limits, and recovery.

## MCP tools

`list_tabs`, `verify_page`, `get_operation_receipt`, `restart_gateway`, `open_tab`, `create_browser_context`, `dispose_browser_context`, `fetch_rendered_page`, `close_tab`, `navigate`, `click`, `fill`, `wait_for`, `press_key`, `type_text`, `hover`, `click_at`, `drag`, `fill_form`, `handle_dialog`, `snapshot`, `screenshot`, `console_list`, `network_list`, `network_get_response_body`, `claim_tab`, `release_tab`, and `run_atomic`.

## Requirements

- Node.js 22.13 or newer with `node:sqlite`. The tested Windows version is pinned in `.node-version`.
- A dedicated Chrome already listening on a loopback CDP URL
- A long random bearer token

The gateway reconnects to the dedicated Chrome by default. To let this gateway start Chrome after an outage, explicitly set `BROWSER_GATEWAY_AUTO_LAUNCH_CHROME=1` and designate it as the sole launcher.

## Install and run

```text
cd <repo-root>
npm ci
npm run build
npm run serve
```

`npm run serve` starts the gateway in the foreground on every OS (Windows, macOS, Linux) using the Node runtime that runs npm -- no hardcoded interpreter path. Press Ctrl+C to stop it. Use `npm run serve:dev` to run the TypeScript source directly via tsx.

### Provide the token

The gateway reads `BROWSER_GATEWAY_TOKEN` (>= 24 chars) from the environment. Set it in your shell, or put it in a project-root `.env` file (see `.env.example`; `.env` is gitignored). A real environment variable always wins over `.env`.

Generate a token:

```bash
# bash / zsh
export BROWSER_GATEWAY_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
# or: openssl rand -base64 32
```

```powershell
# PowerShell
$env:BROWSER_GATEWAY_TOKEN = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
```

```bash
# portable -- writes a .env file (any OS with Node)
node -e "const c=require('crypto');require('fs').writeFileSync('.env','BROWSER_GATEWAY_TOKEN='+c.randomBytes(32).toString('base64url')+'\n')"
```

On Windows you may still use `scripts/run-gateway.ps1`, which now resolves Node from PATH (works with nvm4w, fnm, winget, Scoop) and delegates to the portable launcher. For a persistent service, see the deployment recipes (Windows Task Scheduler, macOS launchd, Linux systemd) in the client compatibility guide.

The default Chrome mode supports visible pages. Unattended launches request no startup window.
For environments where nobody watches (CI, servers), headless is opt-in:

```text
npm run chrome:headless        # or: node scripts/launch-chrome.mjs --headless
# or set BROWSERGATOR_CHROME_HEADLESS=1
```

Headless selects a different Chrome mode. Validate required logins separately during a coordinated mode change.

## Shared agent browser

Browsergator is designed as one always-on browser that many agents share. The gateway attaches to the dedicated Chrome over CDP.

Start the dedicated Chrome (idempotent -- does nothing if it is already up):

```text
npm run chrome
```

This launches a separate Chrome with an isolated, persistent profile at
`<home>/.cache/browsergator/chrome-profile` (must already exist, configurable using `BROWSER_GATEWAY_CHROME_PROFILE`) and a
loopback debug port on `127.0.0.1:9222`. It is NOT your everyday Chrome -- Chrome 136+ no longer
allows remote debugging on the default profile, so a dedicated profile is required. Log in to
any service once in this browser; the session persists across restarts, so every agent works
against an authenticated browser without per-agent login.

Then start the gateway (`npm run serve`). When both are up, the gateway logs `Connected to
agent Chrome` once and reports `browserConnected: true`. Agents can connect and disconnect
freely; the browser and gateway stay running. For always-on setup at logon, see the per-OS
service recipes in the client compatibility guide.

Logs are quiet by default: while Chrome is not yet up the gateway prints a single "waiting for
agent Chrome" notice, not one line per retry. Set `BROWSER_GATEWAY_LOG_LEVEL=debug` (or
`BROWSER_GATEWAY_DEBUG=1`) to see per-attempt detail.

### Desktop menu

On Windows the Browsergator icon lives in the notification area. On macOS it lives in the menu bar. Click **Copy MCP endpoint** to copy the local singleton URL for a client on this computer. The clipboard contains only the URL. Each client supplies its own configured credentials.

Build on the target OS with Rust 1.90+ and its platform toolchain using `npm run build:tray`. Open `dist/tray/Browsergator.exe` on Windows or `dist/tray/Browsergator.app` on macOS. For optional login startup, place a shortcut to the executable in your Windows Startup folder, or add the installed app under macOS Login Items. The macOS build uses local ad-hoc signing. Run one menu per user. Quitting the menu leaves browser jobs running.

The menu reads gateway health every 30 seconds. **Refresh status** checks immediately. A connected browser indicates CDP connectivity. Verify an agent operation through MCP separately. **Start agent Chrome** becomes available when the gateway supports manual start and reports a disconnected browser. This explicit action can open a minimized window. Older gateways support status and copying the endpoint.

The menu defaults to `http://127.0.0.1:8788/mcp`. Override with `BROWSER_GATEWAY_URL` (loopback only), or with the gateway host and port environment variables. Manual start uses an absolute `BROWSER_GATEWAY_TOKEN_FILE` or the inherited `BROWSER_GATEWAY_TOKEN`. Restrict token file access to your user. For a Finder-launched menu on macOS, the existing bearer can also be supplied in `~/Library/Application Support/Browsergator/token` with mode 0600. The menu reads file credentials when you click Start.

### If Chrome is down

Check `/healthz` for the gateway and `/readyz` for the browser. The gateway reconnects with backoff. When the designated operator wants Chrome running, use the menu or `npm run chrome` with the configured, existing agent profile. The unattended launcher requests no startup window. If CDP stays unavailable, inspect the gateway logs and the OS login tasks before attempting another start.

### Intranet login without manual steps (site auth)

If a service rejects agents with a login page (for example Confluence or Jira behind SSO),
configure per-origin Bearer auth instead of logging in by hand. In `.env` (values are the
NAMES of environment variables that hold personal access tokens, never the tokens):

```text
BROWSER_GATEWAY_SITE_AUTH=https://vgcs-confluence.it.volvo.net=CONFLUENCE_TOKEN,https://vgcs-jira.it.volvo.net=JIRA_TOKEN
```

The gateway logs `Site auth enabled` with the origins at start. A protected login tab never
locks an agent: any agent can navigate away from it or close it (see `docs/SECURITY.md`).

## Install for agents (machine-wide)

Browsergator ships agent-facing guidance that teaches any agent how to connect to and drive
the shared browser. One command installs it into **every agent client on the machine**, so
any agent -- in any client, in any repo -- knows to use the shared browser as soon as it is
asked to browse:

```text
npm run install:agent                    # install into every detected client
npm run install:agent -- --dry-run       # preview only, writes nothing
npm run install:agent -- --uninstall     # remove only what this installed
npm run install:agent -- --all           # also install into clients not present yet
npm run install:agent -- --only=claude,codex   # limit to named clients
```

Two install shapes, because agent clients differ:

| Client | Target | Shape |
|---|---|---|
| Claude Code | `~/.claude/skills/` | `bg` skill + `browse` / `browser` / `browsergator` aliases |
| Kiro | `~/.kiro/skills/` | same |
| Codex | `~/.codex/AGENTS.md` | managed markdown block |
| Gemini CLI | `~/.gemini/GEMINI.md` | managed markdown block |
| GitHub Copilot CLI | `~/.copilot/copilot-instructions.md` | managed markdown block |
| Cursor | `~/.cursor/rules/browsergator.md` | managed markdown block |
| Windsurf | `~/.windsurf/rules/browsergator.md` | managed markdown block |

Instruction-file clients get a block delimited by `BEGIN/END BROWSERGATOR` markers, so
re-running replaces only that block and never touches your own content. Skill clients get
their own directories only; sibling skills are left alone.

This copies **no secrets** -- only versioned guidance. After installing, ensure the gateway
and Chrome are running, then in any agent say `/bg` (or "use the shared browser") and it will
know to `list_tabs` first and drive tabs by explicit `pageId`. Per-client MCP registration
(the endpoint + bearer token) is still done per client -- see the client compatibility guide.

Defaults:

- MCP: `http://127.0.0.1:8788/mcp`
- Health: `http://127.0.0.1:8788/healthz`
- Readiness: `http://127.0.0.1:8788/readyz`
- Authenticated diagnostics: `http://127.0.0.1:8788/status`
- CDP: `http://127.0.0.1:9222`

All `/mcp` and `/status` requests require `Authorization: Bearer <token>`. Native clients may omit `Origin`; supplied Origin and Host headers are restricted to loopback.

## Client configuration

Codex, Claude Code, Gemini CLI, and TeamRoom/Forge agents using Claude Code connect directly through Streamable HTTP. GitHub Copilot CLI uses the included stateless stdio adapter because direct HTTP configuration did not expose the gateway tools in the installed CLI during end-to-end verification. The adapter forwards to the same gateway and never owns Chrome. Exact commands and configuration files are in [docs/CLIENT-COMPATIBILITY.md](docs/CLIENT-COMPATIBILITY.md).

MCP client session, `agentId`, `taskId`, browser session, browser context, `pageId`, and `leaseOwnerId` are distinct concepts. A shared client connection may contain several subagents, so every coordinated call carries explicit logical identity.

## Quality gates

```text
npm run lint
npm run typecheck
npm test
npm run build
```

See [docs/PRODUCT-SPEC.md](docs/PRODUCT-SPEC.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), and [docs/SECURITY.md](docs/SECURITY.md).

## Responsible use and accessibility

Browsergator can help people who need an AI-assisted browser interface, including people with disabilities. The operator remains responsible for the accounts, permissions, instructions, data, and actions delegated to an agent. Use it only with authorised systems, keep humans in the loop for consequential actions, and never use it to bypass security or facilitate unlawful activity. Read the full [disclaimer and acceptable-use policy](DISCLAIMER.md).

## Contribute with us

We use our Slowgun workflow to contribute directly to the shared project instead of creating forks. Bring an idea, test a client, fix a rough edge, or improve the docs — then help make Browsergator reach the next level together.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the quality gates and contribution guidelines.

## Publish

The package is prepared for public npm distribution as `browsergator-mcp`:

```powershell
npm pack --dry-run
npm publish --access public
```

The published package contains the compiled `dist/` gateway and stdio adapter. The stable MCP server ID is intentionally still `browser-gateway`, so existing client configurations do not need to change.
