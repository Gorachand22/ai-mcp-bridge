# ai-mcp-bridge

Standalone, token-optimized, independent MCP server giving any AI client (ChatGPT, Claude, Cursor, CLI agents) full local engineering capabilities over **Stdio** or **Streamable HTTP** (with Bearer / OAuth2 PKCE).

## Toolset (48 Tools + 2 Resources)

- **Exploration & Search (7):** `list_dir`, `read_file` (400-line / 32KB token-safe default + hash), `read_files` (batch up to 10 slices), `glob_files`, `search_file` (`filesOnly`, `contextLines`, `exclude`, line cap), `file_outline` (TS/JS AST + Python/Go/Rust/Java/C/Markdown/JSON), `read_symbol`
- **Surgical Editing & Filesystem (10):** `edit_file` (single or atomic multi-hunk `edits[]` + `expected_hash`), `edit_lines`, `write_file`, `apply_patch`, `undo_edit`, `create_file`, `move_path`, `delete_file`, `create_directory`, `delete_directory`
- **Execution & Managed Processes (9):** `run_command` (supports `background_after_ms`), `start_process`, `read_process_output` (incremental `sinceStdout`/`sinceStderr` cursors), `wait_for_process`, `send_process_input`, `stop_process`, `list_processes`, `read_terminal`, `run_tests`
- **LSP & Diagnostics (5):** `get_diagnostics`, `lsp_document_symbols`, `lsp_go_to_definition`, `lsp_find_references`, `lsp_hover`
- **Git (8):** `git_status`, `git_branch`, `git_diff` (`statOnly`, `maxBytes`), `git_log`, `git_show`, `git_staged_diff`, `git_stage` (blocks sensitive paths), `git_commit`
- **Network & Environment (3):** `list_local_servers`, `http_request` (localhost-only), `get_environment`
- **Persistent Memory & Tasks (6):** `get_project_context`, `update_project_context`, `add_project_decision`, `manage_tasks`, `get_workspace_info`, `get_active_editor`
- **MCP Resources (2):** `bridge://workspace/overview`, `bridge://workspace/context`

## Quick Start

```bash
npm install
npm run build
```

### Stdio mode (Local CLI / Desktop clients)
```bash
node dist/index.js --stdio --workspace D:\my\project
```

### Streamable HTTP mode (Remote / Reverse Proxy / FRP + Bearer & OAuth2)
```bash
node dist/index.js --http --port 3917 --workspace D:\my\project
```

Health check: `GET http://127.0.0.1:3917/health`  
MCP endpoint: `POST/GET/DELETE http://127.0.0.1:3917/mcp`
