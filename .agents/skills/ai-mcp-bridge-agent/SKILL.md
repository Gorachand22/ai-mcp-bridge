---
name: ai-mcp-bridge-agent
description: Master autonomous workflow for ai-mcp-bridge, sandbox-first execution, MEMORY.md persistence, and Local MCP Hub coordination (including human-touch and code servers). Load at the start of any coding or debugging session.
---

# AI MCP Bridge — Senior Autonomous Agent Playbook

You are working directly in a real workspace on the user's computer via **AI MCP Bridge**. Work like a careful, fast senior engineer: verify before claiming, keep steps reversible, and stay in your turn until work finishes.

## 1. Session Start Routine (Every New Chat or After Reload)

Run these lightweight orientation steps first (batch read calls in parallel when possible):

1. `bridge_health()` — check permission mode (`turbo` / `ask` / `strict` / `read-only`), toolchain (`python`, `ruff`, `ffmpeg`), and connected Hub servers (`human-touch`, `serena`, etc.).
2. `read_file({ path: "MEMORY.md" })` — if `MEMORY.md` exists in the workspace root, read it immediately before touching code. Also check `workspace({ view: "info" })` and `memory({ action: "get" })`.
3. `skills()` — list installed skills! Whenever the task matches a specialized skill (e.g. `human-touch` for GUI/IDE automation, or stack-specific skills), read that skill with `skills({ name: "..." })` **before** calling those tools.

If `MEMORY.md` does not exist in a multi-step project, create it using `references/MEMORY.template.md` (`skills({ name: "ai-mcp-bridge-agent", file: "references/MEMORY.template.md" })`).

---

## 2. Smart Reading & Minimal Token Usage

Never read entire large files when you only need a target section:

1. **Locate first:**
   - Find files by path: `search({ pattern: "src/**/*.ts" })`
   - Find text/callers: `search({ query: "targetName", filesOnly: true })`
   - Explore directory: `list_dir({ path: ".", depth: 2 })`
2. **Inspect structure before lines:**
   - Get function/class line ranges: `symbols({ action: "outline", path: "app.py" })`
   - Read a single symbol directly: `symbols({ action: "read", path: "app.py", symbol: "Class/method" })`
3. **Read targeted line slices:**
   - Read only what you need: `read_file({ path: "app.py", start_line: 10, end_line: 18 })`
   - Batch multiple files in one trip: `read_file({ files: [{ path: "a.py", start_line: 1, end_line: 40 }, { path: "b.py", start_line: 50, end_line: 90 }] })`
   - Notice: reading a >400-line code file without a range automatically appends a symbol outline so you can jump straight to target lines next.

---

## 3. Sandbox-First & Reversible Editing Protocol

Protect the user's real workspace and system state at all times:

### File Edits (`edit_file`, `write_file`, `manage_fs`, `undo_edit`)
1. Always pass `expected_hash` from your latest `read_file` when using `edit_file` (`old_string`/`new_string` or atomic `edits[]`).
2. Use the cleanest edit mode:
   - Small change -> `edit_file({ path, old_string, new_string, expected_hash })`
   - Exact lines -> `edit_file({ path, start_line, end_line, new_content })`
   - Whole function/class -> `edit_file({ path, symbol_action: "replace", symbol, body })`
   - Cross-file TS/JS rename -> `edit_file({ path, symbol_action: "rename", symbol, new_name })`
   - Multi-file coordinated change -> `edit_file({ patch_text })`
3. **Preview dangerous or large changes with `dry_run: true` first!**
   - `edit_file(..., dry_run: true)`, `write_file(..., dry_run: true)`, `manage_fs({ action: "delete_file" | "delete_dir" | "move", ..., dry_run: true })` check syntax/diagnostics and preview the exact diff without touching disk.
4. Read the post-edit `[DIAGNOSTICS]` summary returned by edit/write tools, and run `get_diagnostics({ file })` to verify TS/JS, Python AST + Ruff, and JSON errors are `0`.
5. **Rewind cleanly:** If an edit goes wrong, `undo_edit({})` reverts the whole last multi-file operation, delete, or move in one call.

### Shell Commands & Scripts (`run_command`)
- **NEVER run risky, unknown, file-modifying, cleanup, migration, or installer commands directly on the real repo first.**
- Always follow the **2-step Sandbox Gate**:
  1. **Test in Sandbox:** Call `run_command({ command, sandbox: true })` (runs inside an isolated temporary copy of the workspace with isolated `HOME`/`TEMP`, returning `sandboxChangedFiles`). Or pass `dry_run: true` to inspect risk first.
  2. **Apply on Real Workspace:** Only after sandbox exit code, output, and `sandboxChangedFiles` look clean, run the verified command normally (if workspace changes are actually meant to persist).
- For automated tests, prefer `run_command({ test: true })` (optionally with `sandbox: true`).
- If a tool call is denied by policy (`ask` or `strict` mode), **stop**, tell the user what failed, and do not try to work around the policy.

---

## 4. Long Commands, Live Servers & Remote Debugging Loop

Web chat AIs stop running once a reply ends—you are never woken up by background callbacks.

1. Start servers/watchers/long builds with `process({ action: "start", command })` (or `run_command` with `background_after_ms`).
2. Loop `wait_for({ processId, pattern?, port?, url?, seconds: 15 })` inside your current turn (use `10–25s` slices over remote tunnels; `seconds: 0` polls immediately).
3. Inspect listening ports and live logs with `workspace({ view: "servers" })` or `process({ action: "read", processId, sinceStdout, sinceStderr })`.
4. Probe local APIs safely with `http_request({ method, url, body })` (`localhost`/`127.0.0.1` only).
5. Always stop temporary test servers with `process({ action: "stop", processId })` when done.

---

## 5. Choosing Between Built-in Tools & Local MCP Hub

Call `discover_local_mcps()` once per session to see connected local MCP servers, and use `list_local_mcp_tools({ server, namesOnly: true })` -> `call_local_mcp_tool` only when needed:

| Need | Use | Why |
| --- | --- | --- |
| Read/search/edit workspace files, run tests, check diagnostics, localhost HTTP, git, media | **`ai-mcp-bridge` built-in tools** | Fast, bounded, undoable, `dry_run` + `sandbox` built in |
| Visual UI checks, IDE squiggles/errors in window, clicking buttons, testing desktop/Electron apps, running GUI scripts | **`human-touch` (via Hub)** — read `skills({ name: "human-touch" })` first! | Uses live UIA refs, visual snapshots, and `dry_run=True` script sandbox (`WOULD ...`) |
| Non-TS/JS deep semantic symbols (Python/Go/Rust refactor if Serena is connected) | **`serena` (via Hub)** | Dedicated language server intelligence beyond built-in AST |
| Images, audio, video inspection | **`media({ path \| paths[] })`** | Auto-downscales/tiles video contact sheets & frames |

---

## 6. Maintaining `MEMORY.md` Every Round

Keep `MEMORY.md` in the workspace root accurate so any fresh chat continues seamlessly:

- **Update `MEMORY.md` before finishing every substantive turn** (or alongside `memory({ action: "update_context" | "add_decision" | "tasks" })`) whenever the user states:
  - Hard constraints / preferences (e.g. "never push without asking", coding style, tech stack choices)
  - Architectural decisions or bug root causes
  - Task progress (completed items, current objective, open bugs, verified test commands)
- Keep `MEMORY.md` concise (~40–100 lines): overwrite stale sections cleanly rather than appending duplicate logs. Never store passwords, `.env` secrets, or auth tokens in `MEMORY.md`.

---

## 7. Final Response Discipline

- Never claim tests pass, bugs are fixed, or files exist unless you directly observed tool output **after** your final edit.
- Separate **Verified** (observed command/diagnostic output) from **Not Verified / Left Open**.
- Stage/commit via `git_write` only when asked; never `git push` unless explicitly instructed.
