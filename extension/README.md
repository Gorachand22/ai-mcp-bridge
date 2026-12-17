# AI MCP Bridge

Turn ChatGPT, Claude.ai, Gemini or any MCP client into a coding agent that works in the folder you have open.

- **23 consolidated built-in tools (20 core + 3 Hub discovery):** targeted file reading, surgical/line/patch/symbol editing, isolated command `sandbox`, `dry_run` previews, background processes, tests, git, TypeScript LSP, Python AST/Ruff diagnostics, image/audio/video of any size, `wait_for`, whole-operation undo, and persistent project memory and tasks.
- **Secure remote access:** OAuth 2.1 with per-client revocable tokens for ChatGPT and Claude.ai connectors, Bearer tokens for local clients, and rate limiting.
- **Ask mode:** risky actions (shell commands, deletes, sensitive files) wait for you to click Allow in VS Code.
- **Local MCP Hub:** connect other MCP servers (browser automation, etc.) and expose them through three lightweight discovery tools.
- **Tunnel-agnostic:** the server binds to `127.0.0.1` only. Publish it with Cloudflare Tunnel, ngrok, Tailscale Funnel or FRP; the project README has a step-by-step remote access guide.

Open a folder, then open **AI MCP Bridge → Control Center** from the activity bar.

Licensed under the PolyForm Strict License 1.0.0: free for noncommercial use; no redistribution or modified versions.
