# AI MCP Bridge Extension

Universal, token-optimized MCP server & dynamic Local MCP Hub inside VS Code / Antigravity IDE.

- **49 Built-in Agentic Tools:** `list_dir`, `read_file` (400-line/32KB window), `read_image`, `read_files`, `file_outline`, `read_symbol`, `edit_file` (atomic multi-edits + hash), `edit_lines`, `move_path`, `apply_patch`, `undo_edit`, `run_command`, `start_process`/`wait_for_process`/cursor logs, `run_tests`, `get_diagnostics`, TS/JS LSP, Git stage/commit/diff, and persistent tasks.
- **Dynamic Local MCP Hub (`tool_discovery`):** Paste any `mcp_config.json` in the Hub tab, connect live to downstream `stdio`/`http` MCP servers, toggle individual servers/tools ON/OFF, and expose them to external AIs through 3 lightweight `tool_discovery` tools without token bloat.
- **Tunnel-Agnostic:** Exposes `http://127.0.0.1:<port>/mcp` (with optional custom Public Base URL field for FRP, Cloudflare Tunnel, ngrok, Tailscale, etc.).
