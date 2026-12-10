# AI MCP Bridge

Turn a web AI chat (ChatGPT, Claude.ai, Gemini, or any MCP client) into a coding agent that works in a real folder on your computer, much like Claude Code or Codex. The bridge is an MCP server with 64 built-in tools: workspace, surgical editing, shell and processes, git, TypeScript LSP, semantic symbols, media, persistent project memory, and a Local MCP Hub. It runs as a VS Code / Antigravity extension or as a standalone CLI.

## How it fits together

```
ChatGPT / Claude.ai ──https──▶ your domain (frps on a VPS) ──tunnel──▶ frpc ──▶ 127.0.0.1:<port>/mcp ──▶ your workspace
```

The server only ever binds to `127.0.0.1`. Remote access goes through a tunnel or reverse proxy you control (FRP, Cloudflare Tunnel, Tailscale, ngrok).

## Tools (64, plus 2 resources)

| Group | Tools |
| --- | --- |
| Explore & read | `list_dir`, `read_file`, `read_files`, `glob_files`, `search_file`, `file_outline`, `read_symbol` |
| Media | `read_image` (one or up to 8 images per call), `read_audio`, `read_video`. Any file size: with ffmpeg installed the bridge downscales images, encodes long audio as compact speech windows and turns video into a contact-sheet overview, keyframes or a clip that fits the size you ask for. |
| Edit & filesystem | `edit_file`, `edit_lines`, `write_file`, `apply_patch`, `undo_edit`, `create_file`, `move_path`, `delete_file`, `create_directory`, `delete_directory` |
| Semantic code | `find_symbol`, `find_referencing_symbols`, `replace_symbol_body`, `insert_after_symbol`, `insert_before_symbol`, `rename_symbol` |
| Execution | `run_command`, `start_process`, `wait_for`, `read_process_output`, `wait_for_process`, `send_process_input`, `stop_process`, `list_processes`, `read_terminal`, `run_tests` |
| Diagnostics & LSP | `get_diagnostics`, `lsp_document_symbols`, `lsp_go_to_definition`, `lsp_find_references`, `lsp_hover` |
| Git | `git_status`, `git_branch`, `git_diff`, `git_log`, `git_show`, `git_staged_diff`, `git_stage`, `git_commit` |
| Memory & context | `get_project_context`, `update_project_context`, `add_project_decision`, `manage_tasks`, `get_workspace_info`, `get_active_editor` |
| Environment | `bridge_health` (self-test), `list_local_servers`, `http_request` (localhost only), `get_environment` |
| Skills | `load_skill`, `get_skill` |
| Local MCP Hub | `discover_local_mcps`, `list_local_mcp_tools`, `call_local_mcp_tool` (shown only when the Hub has servers) |

Resources: `bridge://workspace/overview`, `bridge://workspace/context`.

Every tool carries MCP annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`), so clients like ChatGPT can skip confirmations for reads and ask for deletes or shell commands. `undo_edit` reverts whole operations, multi-file patches, deletes and moves included.

### Keeping a web AI working (no auto-resume)

Web chat apps never wake up after their reply ends. The bridge works around that from both sides: `wait_for` blocks on the server (no tokens spent) until a process exits or prints a pattern, a port opens, a localhost URL answers or a file appears, for up to 120 s per call, and then tells the model to call it again. The server instructions tell the model to stay in its turn and loop `wait_for` until the job is done.

### Local MCP Hub and Serena

Downstream MCP servers you add in the **MCP Hub** tab are not dumped into the tool list. The model sees only the three discovery tools and pulls names and schemas on demand. Any string in a Hub entry can use `${workspaceFolder}`; it is replaced with the open workspace, and the server restarts when the workspace changes. `startupTimeoutSeconds` (default 30, max 600) gives slow servers time to start.

[Serena](https://github.com/oraios/serena) (GPL-3.0, runs as a separate process, not bundled) adds language-server code intelligence for 30+ languages. With [uv](https://docs.astral.sh/uv/) installed, add:

```json
"serena": {
  "command": "uvx",
  "args": ["--python", "3.12", "--from", "git+https://github.com/oraios/serena", "serena", "start-mcp-server",
           "--context", "ide", "--project", "${workspaceFolder}", "--agent-interface", "tools",
           "--enable-web-dashboard", "false", "--open-web-dashboard", "false"],
  "startupTimeoutSeconds": 300
}
```

Use `"uv", ["run", "--python", "3.12", "--directory", "<path to a serena clone>", "serena", "start-mcp-server", ...]` to run a local clone instead. The `ide` context hides Serena's file and shell tools, which the bridge already provides, and `--agent-interface tools` exposes one tool per operation (22 tools) instead of a Python REPL. The first start downloads dependencies and can take a few minutes.

## Security model

Anyone who can call this server can run code on your machine, so the bridge layers several controls.

**Authentication**
- **OAuth 2.1 (recommended for ChatGPT and Claude.ai).** The client registers itself, you approve it on a consent page by pasting the bridge token, and the client then gets its own access and refresh tokens. PKCE (S256) is required, redirect URIs are locked to what the client registered, and refresh tokens rotate. Tokens are stored as SHA-256 hashes. You can see and revoke each client in the Control Center.
- **Bearer token** (`Authorization: Bearer aimcp_...`) for CLI and desktop clients.
- **Token in the URL** (`?token=`) only for clients that can't use either of the above. It can be turned off, and you should turn it off once you use OAuth, because proxies log URLs.
- **Rotate** creates a new master token and disconnects every client, OAuth ones included.
- Wrong credentials are rate limited. Valid credentials are never blocked, so nobody can lock you out.

**Permission modes**

| Mode | Behaviour |
| --- | --- |
| `turbo` | Fully autonomous: every enabled tool runs without asking. |
| `ask` (extension default) | Reads and normal edits run on their own. Shell commands (except safe ones like `git status` or `npm test`), deletes, moves, sensitive files and tools set to "needs approval" show a VS Code prompt: **Allow / Allow for session / Deny**. No answer in 2 minutes counts as Deny. |
| `strict` | Only non-risky operations of tools set to always-allow. Risky actions are refused. |
| `read-only` | Read and inspect tools only. |

**Other guards**
- Every path is confined to the open workspace folders. With no folder open the extension exposes nothing, never your home directory.
- Sensitive files (`.env`, keys, credentials) need permission to read or write. `.git` and `node_modules` can't be deleted.
- Command tripwires block environment dumps, encoded payloads, cloud metadata endpoints and access to the bridge's own credential files. These catch obvious mistakes and prompt injection; they are not a sandbox. The permission mode is the real boundary.
- Command output is scrubbed for secrets. Every tool call goes to the audit log (Activity tab).
- The unauthenticated `/health` endpoint returns only `{status, name}`.

## Quick start (extension)

```bash
npm install
npm run ext:package      # builds extension/ai-mcp-bridge-<version>.vsix
```

Install the VSIX in VS Code or Antigravity, open a project folder, and open **AI MCP Bridge → Control Center**.

### Connect ChatGPT or Claude.ai (remote)
1. Expose the local port through your tunnel. Example FRP client config:
   ```toml
   serverAddr = "<your VPS IP>"
   serverPort = 7000
   auth.method = "token"
   auth.token = "<frp token>"          # must match frps; never commit it

   [[proxies]]
   name = "ai-mcp"
   type = "http"
   localPort = 37190
   customDomains = ["mcp.example.com"]
   ```
   Put TLS (https) in front of frps, for example with Coolify/Traefik. Remote AI apps require https.
2. Save the public URL in the Control Center (`https://mcp.example.com`).
3. In the AI app, add a custom connector with the URL `https://mcp.example.com/mcp` and choose OAuth. Approve it on the consent page by pasting the token from the Control Center.

### Local clients (Claude Code, Cursor, etc.)
Use **Copy Client JSON** or point the client at `http://127.0.0.1:<port>/mcp` with `Authorization: Bearer <token>`.

## Standalone CLI

```bash
npm run build
node dist/index.js --http --port 3917 --workspace D:\my\project --mode ask
node dist/index.js --stdio --workspace D:\my\project
```

| Option | Meaning |
| --- | --- |
| `--http` / `--stdio` | Transport (default http) |
| `--port`, `--host` | Bind address (default `127.0.0.1:3917`) |
| `--workspace <dir>` | Workspace root (repeatable) |
| `--mode` | `turbo` \| `ask` \| `strict` \| `read-only`. With no IDE to answer prompts, `ask` denies risky actions. |
| `--token`, `--no-auth`, `--data-dir` | Auth and storage |

The token is stored in `<data-dir>/auth-token`. Logs only show a masked prefix.

## Development

```bash
npm run typecheck
npm test                 # full end-to-end suites (MCP, OAuth, permissions, hub, stdio)
npm run ext:build        # bundle the extension only
```

Source layout:

```
src/
  auth/        master token, OAuth 2.1 server + persistent store, rate limiter
  core/        AppServices container, errors, shared HTTP helpers
  mcp/         server/transport, agent instructions, tool groups (workspace, edit, git,
               context, execution, lsp, semantic, media, skills, discovery), toolRuntime
  security/    permission modes, workspace confinement, sensitive paths, tool levels
  execution/   command policy/runner, processes, tests, localhost http client
  workspace/   filesystem, editing, search, glob, outline
  hub/         Local MCP Hub (downstream MCP servers)
  extension/   VS Code controller and Control Center webview
```
