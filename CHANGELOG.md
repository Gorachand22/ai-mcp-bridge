# Changelog

All notable changes are listed here. Versions follow [Semantic Versioning](https://semver.org).

## [1.2.0]

### Added
- `wait_for`: waits on the server (it also sees output printed before the call) for a process to exit or print a pattern, a port to open, a localhost URL to answer or a file to appear, so web AIs keep working through long builds in one turn.
- `bridge_health`: self-test of mode, toolchain, Hub servers, limits and processes.
- `read_image` reads up to 8 images per call; large and unusual formats are downscaled or converted.
- `read_video` handles files of any size: contact-sheet overview, keyframes and size-fitted clips. `read_audio` streams long recordings as compact speech windows.
- MCP tool annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`) on every tool.
- Local MCP Hub: `${workspaceFolder}` substitution, `startupTimeoutSeconds`, and forgiving config pasting (VS Code `servers` format and blocks outside `mcpServers`).
- Remote access guide covering Cloudflare Tunnel, ngrok, Tailscale Funnel and FRP.

### Security
- DNS-rebinding guard when authentication is off; the token is no longer rendered in the Control Center's URL boxes.
- Undo history has a memory budget (oldest operations are dropped first).

### Changed
- Control Center redesign: animated glass UI, live stats, sliding tabs, copy buttons everywhere (URLs, token, Hub config, servers, tools, activity) and a show/hide eye for the token.
- Tool list sent to models is ~35% smaller; duplicate tools `wait_for_process`, `read_terminal` and `lsp_document_symbols` were removed (use `wait_for`, `read_process_output`, `file_outline`).
- `undo_edit` reverts whole operations, including multi-file patches, deletes and moves, and can list history.
- Python detection skips Windows Store and Python Install Manager shims.
- License changed to PolyForm Strict 1.0.0 (source-available).

## [1.1.0]

### Added
- OAuth 2.1 with dynamic client registration, PKCE, rotating refresh tokens and per-client revocation.
- Ask mode with VS Code approval prompts; strict and read-only modes.
- Rate limiting for failed authentication; option to disable tokens in URLs.

### Changed
- Tool handlers split by area; Control Center webview moved into separate files.
