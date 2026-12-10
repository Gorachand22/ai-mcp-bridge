# Changelog

All notable changes are listed here. Versions follow [Semantic Versioning](https://semver.org).

## [1.2.0]

### Added
- `wait_for`: waits on the server for a process to exit or print a pattern, a port to open, a localhost URL to answer or a file to appear, so web AIs keep working through long builds in one turn.
- `bridge_health`: self-test of mode, toolchain, Hub servers, limits and processes.
- `read_image` reads up to 8 images per call; large and unusual formats are downscaled or converted.
- `read_video` handles files of any size: contact-sheet overview, keyframes and size-fitted clips. `read_audio` streams long recordings as compact speech windows.
- MCP tool annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`) on every tool.
- Local MCP Hub: `${workspaceFolder}` substitution, `startupTimeoutSeconds`, and forgiving config pasting (VS Code `servers` format and blocks outside `mcpServers`).
- Remote access guide covering Cloudflare Tunnel, ngrok, Tailscale Funnel and FRP.

### Changed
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
