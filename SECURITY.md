# Security Policy

AI MCP Bridge lets an AI run commands and edit files on your machine, so security reports are taken seriously.

## Reporting a vulnerability

Please report privately through GitHub's **Report a vulnerability** button (Security tab → Advisories). Do not open a public issue.

Include what you found, how to reproduce it, the affected version (`bridge_health` shows it) and the impact you expect. You should get a first response within 7 days.

## In scope

- Escaping the workspace (path traversal, symlinks) or reading files the permission mode should block
- Bypassing authentication, OAuth flows, approval prompts or permission modes
- Secrets leaking into logs, tool output or the Control Center
- Remote code execution without an authorized client

## Out of scope

- Actions an authorized client performs in `turbo` mode: that mode is fully trusted by design
- Command tripwires being bypassable on their own: they are a safety net, the permission mode is the boundary
- Vulnerabilities in downstream MCP servers you add to the Hub (report those to their projects)

## Hardening tips

- Use OAuth for remote clients and turn off "Allow token in URL".
- Keep `ask` mode on if you want to approve shell commands and deletes.
- Rotate the token if it was ever shown in a screenshot, log or chat.
