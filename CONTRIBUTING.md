# Contributing to AI MCP Bridge

Thanks for helping. Bug reports, docs fixes, new Hub recipes and code are all welcome.

## Ground rules

- Keep the built-in tool list small. A new tool needs a clear gap that existing tools or a Hub server can't fill. Prefer improving an existing tool.
- No internet fetch or search tools: web AIs already have their own.
- Security first: every path stays inside the workspace, risky actions go through the permission manager, and secrets never reach logs or tool output.
- Never copy code from GPL projects (for example Serena) into this MIT codebase. Integrate them as downstream Hub servers.

## Setup

```bash
npm install
npm run typecheck
npm test
```

Tests start a real bridge over Streamable HTTP and stdio. Media tests are skipped when `ffmpeg` is not on `PATH`.

To try the extension, run `npm run ext:package` and install `extension/ai-mcp-bridge-<version>.vsix`.

## Adding or changing a tool

1. Register it in the matching file under `src/mcp/` and wrap the handler in `runTool(...)`.
2. Add it to `MCP_TOOL_DEFINITIONS` in `src/security/toolPermissions.ts` with the right `effect` (`read`, `write`, `destructive`, `execute` or `external`). This drives MCP annotations and read-only mode.
3. Add a test under `test/` (see `test/helpers.ts` for `startBridge`).
4. Update the tool table in `README.md`, and `src/mcp/agentInstructions.ts` if models need to know when to use it.

## Adding a Hub recipe

Tested a downstream MCP server that works well through the Hub? Add a short section under "Recommended add-ons" in `README.md` with its link, license, a working JSON entry and any platform notes.

## Pull requests

- One focused change per PR, with a short description of what and why.
- `npm run typecheck` and `npm test` pass.
- Conventional commit style is appreciated (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`).

## Reporting security issues

Please don't open public issues for vulnerabilities. See [SECURITY.md](SECURITY.md).
