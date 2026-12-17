<div align="center">

<img src="extension/assets/icon.png" alt="AI MCP Bridge logo" width="96" height="96">

# AI MCP Bridge

**Use ChatGPT, Claude.ai, Gemini or any MCP client as a coding agent on your own computer.**

A secure, local MCP server that gives web AI chats the same workspace powers as Claude Code or Codex: read, search, surgically edit, run commands, test, use git, see images and video, and plug in more MCP servers on demand.

[![License: PolyForm Strict](https://img.shields.io/badge/License-PolyForm%20Strict%201.0.0-orange.svg)](LICENSE)
[![Download VSIX](https://img.shields.io/badge/Download-VSIX-2ea44f?logo=github)](https://github.com/Gorachand22/ai-mcp-bridge/releases/latest)
[![MCP](https://img.shields.io/badge/Model%20Context%20Protocol-server-6E56CF)](https://modelcontextprotocol.io)
[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![VS Code / Antigravity](https://img.shields.io/badge/VS%20Code%20%7C%20Antigravity-extension-007ACC?logo=visualstudiocode&logoColor=white)](#quick-start)
[![CI](https://github.com/Gorachand22/ai-mcp-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/Gorachand22/ai-mcp-bridge/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/Gorachand22/ai-mcp-bridge?style=social)](https://github.com/Gorachand22/ai-mcp-bridge/stargazers)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

[Download](#download) · [Quick start](#quick-start) · [Connect your AI](#connect-your-ai) · [Tools](#tools) · [Recommended add-ons](#recommended-add-ons-local-mcp-hub) · [Security](#security) · [FAQ](#faq)

<br>

<img src="docs/images/control-center.png" alt="AI MCP Bridge Control Center: live status, endpoints with copy buttons, permission modes and access token" width="720">

<sub>The Control Center inside VS Code / Antigravity</sub>

</div>

---

## Why

Web AI chats are great at reasoning but can't touch your files. Desktop agents can, but they lock you into one vendor. AI MCP Bridge sits in between: you keep using the chat app you like, and it works in a real folder on your machine through the [Model Context Protocol](https://modelcontextprotocol.io).

```
ChatGPT / Claude.ai / Gemini ──https──▶ your tunnel (FRP, Cloudflare, Tailscale…) ──▶ 127.0.0.1/mcp ──▶ your workspace
Claude Code / Cursor / Codex  ─────────────── stdio or http://127.0.0.1 ─────────────────▶
```

The server only ever listens on `127.0.0.1`. Remote access goes through a tunnel you control.

## Features

- **23 consolidated built-in tools (20 core + 3 Hub discovery)** for a full coding loop: explore, read exact line slices (`start_line`/`end_line`), edit atomically (`old_string`, `start_line`, `patch_text`, `symbol_action`), preview with `dry_run`, run safely in an isolated `sandbox`, manage processes, test, diagnose (TS/JS + Python AST/Ruff + JSON), review diffs, commit.
- **Works with web chats that never wake up on their own.** `wait_for` blocks on the server (default 15 s for remote proxies, tunable 0–120 s with progress heartbeats, no tokens spent) until a build finishes, a server opens a port or a log line appears, and the built-in agent playbook tells the model to keep working in the same turn.
- **Undo that covers whole operations.** `undo_edit` reverts multi-file patches, deletes and moves in one call.
- **Media of any size.** `media` auto-detects image (up to 8 per call), video (contact-sheet overview, keyframes, or fitted clip), and audio (compact speech windows + waveform). (Needs [ffmpeg](https://ffmpeg.org) for anything beyond small files.)
- **Local MCP Hub.** Add any other MCP server (browser automation, language servers, databases) once. The AI discovers its tools on demand, so your tool list stays small.
- **Safe by default.** OAuth 2.1 for remote clients, an **Ask** mode with VS Code approval prompts, workspace confinement, secret scrubbing, MCP tool annotations and an audit log.
- **Project memory.** Context, decisions and task checklists persist across chats.
- **Two ways to run:** a VS Code / Antigravity extension with a Control Center UI, or a standalone CLI (HTTP or stdio).

## Download

**[⬇ Download the latest `.vsix` from Releases](https://github.com/Gorachand22/ai-mcp-bridge/releases/latest)**: no build tools needed.

Works in VS Code, Antigravity, Cursor, Windsurf and other VS Code-based editors. Optional extras: [ffmpeg](https://ffmpeg.org/download.html) for large images, audio and video, and [uv](https://docs.astral.sh/uv/getting-started/installation/) for Python-based add-ons such as Serena.

## Quick start

1. **Install:** in your editor open the Extensions view → `…` menu → **Install from VSIX…** → pick the downloaded file.
2. **Open your project folder** (File → Open Folder). The bridge only ever sees folders you open.
3. **Open the Control Center:** click the AI MCP Bridge icon in the activity bar. The server starts automatically and shows your local URL and token.
4. **Connect an AI** (next section) and ask it to run `bridge_health`.

<details>
<summary>Build from source instead</summary>

Requires Node.js 20+.

```bash
git clone https://github.com/Gorachand22/ai-mcp-bridge.git
cd ai-mcp-bridge
npm install
npm run ext:package        # creates extension/ai-mcp-bridge-<version>.vsix
```

</details>

## Connect your AI

### ChatGPT, Claude.ai and other web apps (remote)

Web apps run in the cloud and need a public **https** address that reaches the bridge on your PC. That's what a **tunnel** does. Pick one; the [remote access guide](docs/remote-access.md) has step-by-step instructions for each, written for non-developers too.

| Tunnel | Cost | Stable address | Setup |
| --- | --- | --- | --- |
| Cloudflare Quick Tunnel | Free, no account | No | `cloudflared tunnel --url http://127.0.0.1:37190` |
| ngrok | Free plan | Yes | `ngrok http 37190 --url=https://<you>.ngrok-free.app` |
| Tailscale Funnel | Free | Yes | `tailscale funnel 37190` |
| Cloudflare named tunnel | Free + your domain | Yes | [guide](docs/remote-access.md#option-4-cloudflare-named-tunnel-your-own-domain) |
| FRP on your own VPS | Free (Oracle Always Free + DuckDNS) | Yes | [guide](docs/remote-access.md#option-5-frp-on-your-own-server-full-control) |

Then:

1. Paste the public URL into **Public URL** in the Control Center.
2. In the AI app, add a custom connector with `https://<your public URL>/mcp` and choose **OAuth**.
3. Approve it on the consent page by pasting the token from the Control Center.

### Claude Code, Cursor, Codex and other local clients

Click **Copy Client JSON** in the Control Center, or point the client at `http://127.0.0.1:<port>/mcp` with the header `Authorization: Bearer <token>`. Stdio clients can run the CLI directly (see [Standalone CLI](#standalone-cli)).

### First message to try

> Run `bridge_health`, then read the project and tell me how to run its tests.

## Tools

| Group | Tools |
| --- | --- |
| Explore & read | `list_dir`, `read_file` (single/batch + `start_line`/`end_line`), `search` (`query` or `pattern`) |
| Code intelligence & LSP | `symbols` (`outline`, `read`, `find`, `refs`, `definition`, `hover`), `get_diagnostics` (TS/JS, Python AST/Ruff, JSON, IDE) |
| Edit & filesystem | `edit_file` (`old_string`, `edits[]`, `start_line`, `patch_text`, `symbol_action`, `dry_run`), `write_file`, `manage_fs` (`mkdir`, `move`, `delete_file`, `delete_dir`), `undo_edit` |
| Execution & network | `run_command` (shell or `test: true`, `sandbox: true`, `dry_run`), `process` (`start`, `read`, `input`, `stop`, `list`, `servers`), `wait_for`, `http_request` (localhost only) |
| Git | `git_read` (`status`, `branch`, `diff`, `staged_diff`, `log`, `show`), `git_write` (`stage`, `commit`, `dry_run`) |
| Workspace, memory & media | `workspace` (`info`, `editor`, `env`, `servers`, `processes`, `context`, `all`), `memory` (`get`, `update_context`, `add_decision`, `tasks`), `media` (image/audio/video), `skills`, `bridge_health` |
| Local MCP Hub | `discover_local_mcps`, `list_local_mcp_tools`, `call_local_mcp_tool` (only shown when the Hub has servers) |

Resources: `bridge://workspace/overview`, `bridge://workspace/context`.

Every tool carries MCP annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`), so clients can skip confirmations for reads and ask before deletes or shell commands. There is deliberately no internet fetch tool: web AIs already have their own browsing, and `http_request` only reaches localhost.

### Keeping a web AI working

Web chat apps don't resume after their reply ends, so "start the build and check back later" silently stops. The bridge handles this from both sides:

- **Server side:** `wait_for` waits up to 120 s (default 15 s) per call for a process to exit or print a pattern, a port to open, a localhost URL to answer or a file to appear. If the job isn't done, the result tells the model to call it again.
- **Model side:** the server instructions (sent on connect) tell the model to stay in its turn and loop `wait_for` until the work is finished.

### Skills & Persistent `MEMORY.md`

A built-in starter skill is included at [`.agents/skills/ai-mcp-bridge-agent/SKILL.md`](.agents/skills/ai-mcp-bridge-agent/SKILL.md) with a [`MEMORY.template.md`](.agents/skills/ai-mcp-bridge-agent/references/MEMORY.template.md) template teaching remote AIs targeted line reads, sandbox-first shell checks, `dry_run` previews, local MCP Hub routing, and end-of-round `MEMORY.md` updates. Any project containing `.agents/skills/` is auto-discovered, or you can add global skill folders (such as this repo's `.agents/skills` or `human-touch`'s `skills/` directory) once in Control Center → **Skills**.

## Recommended add-ons (Local MCP Hub)

The bridge stays small on purpose. Anything else can be plugged into the **MCP Hub** tab of the Control Center using the same JSON format as Claude Desktop or Cursor. Nothing is installed or enabled unless you add it.

The AI never receives the Hub's tools up front. It calls `discover_local_mcps`, lists tool names with `list_local_mcp_tools` (`namesOnly: true`), fetches one schema, then runs `call_local_mcp_tool`. A server with 100 tools costs almost nothing until it is used.

Hub entries support two extras:

- **`${workspaceFolder}`** in `command`, `args`, `env`, `cwd` or `url` is replaced with the open workspace. The server restarts when the workspace changes.
- **`startupTimeoutSeconds`** (default 30, max 600) gives slow servers time to install and start.

### Serena: code intelligence for 30+ languages

[**Serena**](https://github.com/oraios/serena) wraps real language servers (Python, Go, Rust, Java, C#, C/C++, PHP, Ruby, Kotlin and more) and adds symbol search, references, safe renames and symbol-level edits. The bridge's built-in semantic tools cover TypeScript/JavaScript; Serena covers the rest. Requires [uv](https://docs.astral.sh/uv/getting-started/installation/).

```json
"serena": {
  "command": "uvx",
  "args": [
    "-p", "3.13", "--from", "serena-agent",
    "serena", "start-mcp-server",
    "--context", "ide",
    "--project", "${workspaceFolder}",
    "--agent-interface", "tools",
    "--enable-web-dashboard", "false",
    "--open-web-dashboard", "false"
  ],
  "startupTimeoutSeconds": 300
}
```

- `uvx … --from serena-agent` runs the latest release from PyPI, the same way `npx -y` runs an npm package. To track the development branch instead, use `--from git+https://github.com/oraios/serena`.
- `--context ide` hides Serena's file and shell tools, which the bridge already provides.
- `--agent-interface tools` exposes one MCP tool per operation instead of a Python REPL.
- The first start downloads dependencies and language servers and can take a few minutes.
- On first start Serena detects the project's main language and saves it to `.serena/project.yml` in your project. For mixed projects (for example Python + TypeScript), list every language under `language_servers` there and press **Refresh** in the Hub. Otherwise Serena reports files in the other languages as "ignored".

Serena is GPL-3.0 and runs as its own process; it is not bundled with or part of this project.

### Chrome DevTools MCP: drive and inspect a browser

[**Chrome DevTools MCP**](https://github.com/ChromeDevTools/chrome-devtools-mcp) lets the AI open pages, click, fill forms, read the console and network, take screenshots and run performance traces.

```json
"chrome-devtools": {
  "command": "npx",
  "args": ["-y", "chrome-devtools-mcp@latest"]
}
```

On Windows use `"command": "cmd.exe"` and put `"/c", "npx"` at the start of `args`. To attach to a Chrome you started with `--remote-debugging-port=9222`, add `"--browserUrl", "http://localhost:9222"`.

### Pasting configs

Paste the same JSON you'd use in Claude Desktop, Cursor or VS Code. The Hub accepts `{"mcpServers": {...}}`, VS Code's `{"servers": {...}}`, and even a server block that ended up outside `mcpServers` by mistake; it saves everything in the standard shape. A complete example:

```json
{
  "mcpServers": {
    "chrome-devtools": { "command": "npx", "args": ["-y", "chrome-devtools-mcp@latest"] },
    "serena": {
      "command": "uvx",
      "args": ["-p", "3.13", "--from", "serena-agent", "serena", "start-mcp-server", "--context", "ide",
               "--project", "${workspaceFolder}", "--agent-interface", "tools",
               "--enable-web-dashboard", "false", "--open-web-dashboard", "false"],
      "startupTimeoutSeconds": 300
    }
  }
}
```

Don't add the bridge itself to its own Hub; such entries are skipped.

Have a favourite MCP server that works well through the Hub? Open a pull request to add it here.

## Security

Anyone who can call this server can run code on your machine, so several layers are on by default.

**Authentication**
- **OAuth 2.1** (recommended for web apps): dynamic client registration, PKCE (S256), redirect URIs locked to registration, rotating refresh tokens, SHA-256-hashed storage, per-client revoke in the Control Center.
- **Bearer token** (`Authorization: Bearer aimcp_…`) for local clients.
- **Token in the URL** (`?token=`) only for clients that support neither. Turn it off once you use OAuth, because proxies log URLs.
- **Rotate** issues a new master token and disconnects every client.
- Failed attempts are rate limited; valid credentials are never locked out.

**Permission modes**

| Mode | Behaviour |
| --- | --- |
| `turbo` | Fully autonomous: every enabled tool runs without asking. |
| `ask` (extension default) | Reads and normal edits run freely. Shell commands (except safe ones like `git status`, `npm test`), deletes, moves, sensitive files and tools set to "needs approval" show a VS Code prompt: **Allow / Allow for session / Deny**. No answer in 2 minutes means Deny. |
| `strict` | Only non-risky operations of always-allowed tools. |
| `read-only` | Read and inspect tools only. |

**Other guards**
- All paths are confined to the open workspace folders. With no folder open, nothing is exposed.
- Sensitive files (`.env`, keys, credentials) need permission. `.git` and `node_modules` can't be deleted.
- Command tripwires block environment dumps, encoded payloads, cloud metadata endpoints and access to the bridge's own credentials. They catch mistakes and prompt injection; the permission mode is the real boundary.
- Command output is scrubbed for secrets, and every tool call is written to the audit log (Activity tab).
- DNS-rebinding guard: with authentication turned off, only requests addressed to localhost or your saved public URL are served, so a web page can't drive the bridge through your browser.
- The Control Center never shows the token in URLs; copy buttons add it only when you ask.

Found a vulnerability? Please follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## Standalone CLI

```bash
npm run build
node dist/index.js --http --port 3917 --workspace /path/to/project --mode ask
node dist/index.js --stdio --workspace /path/to/project
```

| Option | Meaning |
| --- | --- |
| `--http` / `--stdio` | Transport (default http) |
| `--port`, `--host` | Bind address (default `127.0.0.1:3917`) |
| `--workspace <dir>` | Workspace root (repeatable) |
| `--mode` | `turbo` \| `ask` \| `strict` \| `read-only`. Without an IDE to answer prompts, `ask` denies risky actions. |
| `--token`, `--no-auth`, `--data-dir` | Authentication and storage |

The token is stored in `<data-dir>/auth-token`; logs show only a masked prefix. Set `AI_BRIDGE_MAX_MEDIA_BYTES` to change the largest media file accepted (default 4 GB).

## FAQ

**Can ChatGPT edit files on my computer?**
Yes. Add the bridge as a custom MCP connector in ChatGPT (developer mode) through an https tunnel, approve it with OAuth, and ChatGPT can read, edit and run code in the folder you opened, within the permission mode you chose.

**How is this different from Claude Code or Codex?**
Those are agents with their own model. This is the workspace half only: you bring the model, in whichever chat app you prefer, including ones with no local agent of their own.

**Is it safe to expose to the internet?**
The server itself only listens on localhost. Expose it through a tunnel with https, use OAuth, and keep `ask` mode on if you want to approve shell commands and deletes yourself.

**Does it need ffmpeg?**
Only for large or unusual media. Small PNG/JPEG/WebP/GIF images, short audio and small MP4 clips work without it. `bridge_health` tells the AI what is available.

**Which languages get semantic code tools?**
TypeScript and JavaScript out of the box. Add [Serena](#serena-code-intelligence-for-30-languages) through the Hub for most other languages.

**Why doesn't the AI see all my Hub tools?**
By design. Large tool lists waste context and confuse models, so Hub tools are discovered on demand.

## Development

```bash
npm run typecheck
npm test                 # end-to-end suites: MCP, OAuth, permissions, hub, media, undo, stdio
npm run ext:build        # bundle the extension only
```

```
src/
  auth/        master token, OAuth 2.1 server and store, rate limiter
  core/        service container, errors, HTTP helpers, per-call context
  mcp/         server and transports, agent playbook, tool groups, annotations
  media/       ffmpeg helpers for images, audio and video
  security/    permission modes, workspace confinement, sensitive paths, tool effects
  execution/   command policy and runner, processes, tests, localhost HTTP
  workspace/   filesystem, editing and undo history, search, glob, outline
  hub/         Local MCP Hub (downstream MCP servers)
  extension/   VS Code controller and Control Center webview
```

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Release notes are in [CHANGELOG.md](CHANGELOG.md).

## License

Source-available under the [PolyForm Strict License 1.0.0](LICENSE): free for personal and other noncommercial use. Redistribution, modified versions and commercial use are not permitted without permission. Contributions are welcome under the terms in [CONTRIBUTING.md](CONTRIBUTING.md).

Add-ons you connect through the Hub are separate programs under their own licenses.
