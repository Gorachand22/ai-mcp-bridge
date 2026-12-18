import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolDefinition, ToolPermissionLevel } from "../security/toolPermissions.js";
import type { McpHubSnapshot } from "../hub/mcpHub.js";
import type { SkillsSnapshot } from "../skills/skillsManager.js";
import type { AuditRecord } from "../audit/auditEngine.js";
import type { PermissionMode } from "../security/permissionManager.js";
import type { OAuthClientSummary } from "../auth/oauthStore.js";
import type { DetectedDrive } from "../security/externalAccess.js";

export interface ExtensionUiState {
  running: boolean;
  port: number;
  host: string;
  requireAuth: boolean;
  allowQueryToken: boolean;
  allowExternalRead: boolean;
  allowExternalWrite: boolean;
  allowedDrives: string[];
  availableDrives: DetectedDrive[];
  oauthClients: OAuthClientSummary[];
  permissionMode: PermissionMode;
  publicBaseUrl: string;
  token: string;
  sessionsCount: number;
  workspaces: Array<{ name: string; path: string }>;
  toolDefinitions: ToolDefinition[];
  toolPermissions: Record<string, ToolPermissionLevel>;
  exposedToolCount: number;
  hub: McpHubSnapshot;
  skills: SkillsSnapshot;
  audit: AuditRecord[];
  debugLogPath: string;
  lastError?: string;
}

export interface ControlCenterAssets {
  /** Absolute path of the extension's media folder (controlCenter.html/.css/.js). */
  mediaDir: string;
  /** Per-render random nonce for the script tag. */
  nonce: string;
  /** webview.cspSource of the hosting webview. */
  cspSource: string;
  /** Webview URIs (webview.asWebviewUri) for the stylesheet and script. */
  styleUri: string;
  scriptUri: string;
}

let cachedMarkup: { dir: string; html: string } | undefined;

function readMarkup(mediaDir: string): string {
  if (cachedMarkup?.dir !== mediaDir) {
    cachedMarkup = { dir: mediaDir, html: fs.readFileSync(path.join(mediaDir, "controlCenter.html"), "utf8") };
  }
  return cachedMarkup.html;
}

/**
 * Builds the Control Center document. Markup, styles and script live as real files in
 * extension/media so they can be edited with normal tooling; this only wires the CSP.
 */
export function renderControlCenterHtml(assets: ControlCenterAssets): string {
  const { nonce, cspSource, styleUri, scriptUri } = assets;
  const csp = [
    "default-src 'none'",
    `style-src ${cspSource} 'unsafe-inline'`,
    `img-src ${cspSource} data:`,
    `script-src 'nonce-${nonce}'`,
  ].join("; ");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <title>AI MCP Bridge</title>
  <link rel="stylesheet" href="${styleUri}" />
</head>
<body>
${readMarkup(assets.mediaDir)}
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
