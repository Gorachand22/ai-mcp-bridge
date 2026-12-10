# Contributing to AI MCP Bridge

Thanks for helping. Bug reports, docs fixes, new Hub recipes and code are all welcome.

## License of contributions

AI MCP Bridge is source-available under the [PolyForm Strict License 1.0.0](LICENSE), not an open-source license. You may fork this repository on GitHub and change your fork **only** to prepare contributions back to this repository. Publishing, distributing or selling your fork or a modified version is not allowed.

By opening a pull request you confirm that:

1. the contribution is your own work, or you have the right to submit it;
2. you grant the copyright holder a perpetual, worldwide, royalty-free, irrevocable license to use, modify, sublicense and distribute your contribution as part of this project, under this or any future license;
3. you do not include code copied from other projects unless its license allows this (never GPL code such as Serena).

## Ground rules

- Keep the built-in tool list small. A new tool needs a clear gap that existing tools or a Hub server can't fill. Prefer improving an existing tool.
- No internet fetch or search tools: web AIs already have their own.
- Security first: every path stays inside the workspace, risky actions go through the permission manager, and secrets never reach logs or tool output.
- Never copy code from other projects (especially GPL ones such as Serena) into this codebase. Integrate them as downstream Hub servers.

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

## Releasing (maintainers)

1. Bump `version` in `package.json`, `extension/package.json` and `src/version.ts`, and add a section to `CHANGELOG.md`.
2. Commit, then tag and push: `git tag v1.2.0 && git push origin v1.2.0`.
3. The **Release** workflow tests, builds and attaches `ai-mcp-bridge-<version>.vsix` to a GitHub Release with notes from the changelog. If the `OVSX_PAT` or `VSCE_PAT` repository secrets exist, it also publishes to Open VSX and the VS Code Marketplace.
