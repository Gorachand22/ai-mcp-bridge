import type { ToolDefinition, ToolPermissionLevel } from "../security/toolPermissions.js";
import type { McpHubSnapshot } from "../hub/mcpHub.js";
import type { SkillsSnapshot } from "../skills/skillsManager.js";
import type { AuditRecord } from "../audit/auditEngine.js";
import type { PermissionMode } from "../security/permissionManager.js";
import type { OAuthClientSummary } from "../auth/oauthStore.js";

export interface ExtensionUiState {
  running: boolean;
  port: number;
  host: string;
  requireAuth: boolean;
  allowQueryToken: boolean;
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

export function renderControlCenterHtml(nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <title>AI MCP Bridge</title>
  <style>
    :root {
      --canvas: #07080f;
      --glass-bg: linear-gradient(155deg, rgba(255, 255, 255, 0.068) 0%, rgba(255, 255, 255, 0.022) 100%);
      --glass-solid: rgba(18, 20, 32, 0.62);
      --glass-border: rgba(255, 255, 255, 0.11);
      --glass-highlight: rgba(255, 255, 255, 0.18);
      --input-bg: rgba(7, 9, 17, 0.66);
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent-1: #6366f1;
      --accent-2: #38bdf8;
      --accent-grad: linear-gradient(135deg, #6366f1 0%, #38bdf8 100%);
      --ok: #34d399;
      --warn: #fbbf24;
      --err: #f87171;
    }
    * { box-sizing: border-box; }
    html, body { min-height: 100%; }
    body {
      margin: 0;
      padding: 12px;
      font-family: var(--vscode-font-family, "Inter", "Segoe UI", system-ui, sans-serif);
      font-size: 12px;
      color: var(--text);
      background: var(--canvas);
      position: relative;
      overflow-x: hidden;
    }

    /* Ambient frosted-glass gradient backdrop */
    .ambient-bg {
      position: fixed;
      inset: 0;
      pointer-events: none;
      z-index: 0;
      overflow: hidden;
    }
    .orb {
      position: absolute;
      border-radius: 50%;
      filter: blur(55px);
      opacity: 0.55;
    }
    .orb-1 {
      width: 240px; height: 240px;
      top: -80px; right: -60px;
      background: radial-gradient(circle, rgba(139, 92, 246, 0.65) 0%, rgba(56, 189, 248, 0.15) 60%, transparent 100%);
    }
    .orb-2 {
      width: 260px; height: 260px;
      bottom: -90px; left: -70px;
      background: radial-gradient(circle, rgba(99, 102, 241, 0.55) 0%, rgba(168, 85, 247, 0.2) 60%, transparent 100%);
    }
    .orb-3 {
      width: 180px; height: 180px;
      top: 42%; left: 30%;
      background: radial-gradient(circle, rgba(56, 189, 248, 0.22) 0%, transparent 72%);
    }

    .shell {
      position: relative;
      z-index: 1;
      max-width: 820px;
      margin: 0 auto;
    }

    .glass {
      background: var(--glass-bg);
      backdrop-filter: blur(20px) saturate(150%);
      -webkit-backdrop-filter: blur(20px) saturate(150%);
      border: 1px solid var(--glass-border);
      border-radius: 14px;
      box-shadow: inset 0 1px 0 var(--glass-highlight), 0 12px 32px rgba(0, 0, 0, 0.42);
      padding: 12px;
      margin-bottom: 10px;
    }

    .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .nowrap { flex-wrap: nowrap; }
    .between { justify-content: space-between; }

    .brand-title {
      font-size: 13px;
      font-weight: 700;
      letter-spacing: 0.2px;
      background: linear-gradient(90deg, #f8fafc 0%, #c7d2fe 100%);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }

    .pill-badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(255, 255, 255, 0.12);
      color: var(--text);
      white-space: nowrap;
    }

    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--muted);
      flex-shrink: 0;
    }
    .dot.ok { background: var(--ok); box-shadow: 0 0 8px var(--ok); }
    .dot.warn { background: var(--warn); box-shadow: 0 0 8px var(--warn); }
    .dot.err { background: var(--err); box-shadow: 0 0 8px var(--err); }

    button {
      background: rgba(255, 255, 255, 0.07);
      color: var(--text);
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 8px;
      padding: 5px 10px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.15s ease;
      backdrop-filter: blur(8px);
    }
    button:hover {
      background: rgba(255, 255, 255, 0.13);
      border-color: rgba(255, 255, 255, 0.24);
    }
    button:active { transform: translateY(1px); }
    button.primary {
      background: var(--accent-grad);
      color: #ffffff;
      border-color: rgba(255, 255, 255, 0.22);
      box-shadow: 0 4px 14px rgba(99, 102, 241, 0.35);
    }
    button.primary:hover { filter: brightness(1.08); }
    button.sm { padding: 4px 9px; font-size: 11px; }
    button.xs { padding: 3px 7px; font-size: 10.5px; }
    button.danger {
      background: rgba(239, 68, 68, 0.12);
      border-color: rgba(248, 113, 113, 0.35);
      color: #fecaca;
    }
    button.danger:hover { background: rgba(239, 68, 68, 0.22); }

    .tabs {
      display: grid;
      grid-template-columns: repeat(5, 1fr);
      gap: 4px;
      background: rgba(255, 255, 255, 0.04);
      backdrop-filter: blur(16px);
      border: 1px solid var(--glass-border);
      border-radius: 11px;
      padding: 4px;
      margin-bottom: 10px;
    }
    .tab-btn {
      background: transparent;
      border: 1px solid transparent;
      color: var(--muted);
      padding: 6px 4px;
      border-radius: 8px;
      font-size: 11px;
      font-weight: 600;
    }
    .tab-btn:hover { color: var(--text); background: rgba(255, 255, 255, 0.04); }
    .tab-btn.active {
      background: var(--accent-grad);
      color: #ffffff;
      border-color: rgba(255, 255, 255, 0.22);
      box-shadow: 0 3px 12px rgba(99, 102, 241, 0.35);
    }

    .card-title {
      font-size: 12px;
      font-weight: 700;
      margin: 0 0 8px;
      color: #f8fafc;
      letter-spacing: 0.15px;
    }
    .muted { color: var(--muted); font-size: 11px; line-height: 1.4; }
    code {
      background: rgba(255, 255, 255, 0.08);
      padding: 1px 5px;
      border-radius: 4px;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 10.5px;
      color: #c7d2fe;
    }
    label.field { display: block; font-size: 11px; color: var(--muted); margin: 9px 0 4px; }

    input[type="text"], input[type="number"], input[type="password"], textarea {
      width: 100%;
      background: var(--input-bg);
      color: var(--text);
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 9px;
      padding: 7px 10px;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      outline: none;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }
    input:focus, textarea:focus {
      border-color: rgba(99, 102, 241, 0.75);
      box-shadow: 0 0 0 2px rgba(99, 102, 241, 0.2);
    }
    textarea { min-height: 135px; resize: vertical; line-height: 1.45; }

    .mono-box {
      background: var(--input-bg);
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 9px;
      padding: 7px 10px;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      color: #bae6fd;
      word-break: break-all;
      margin-bottom: 8px;
    }

    .pill-group { display: flex; gap: 5px; flex-wrap: wrap; }
    .pill {
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 10.5px;
      font-weight: 600;
      cursor: pointer;
      border: 1px solid rgba(255, 255, 255, 0.12);
      background: rgba(255, 255, 255, 0.05);
      color: var(--muted);
    }
    .pill.active {
      background: var(--accent-grad);
      color: #ffffff;
      border-color: rgba(255, 255, 255, 0.25);
    }

    .scroll-box {
      max-height: 410px;
      overflow-y: auto;
      border: 1px solid rgba(255, 255, 255, 0.09);
      border-radius: 10px;
      background: rgba(7, 9, 17, 0.42);
    }
    .scroll-box::-webkit-scrollbar, .server-body::-webkit-scrollbar, textarea::-webkit-scrollbar {
      width: 6px;
    }
    .scroll-box::-webkit-scrollbar-thumb, .server-body::-webkit-scrollbar-thumb, textarea::-webkit-scrollbar-thumb {
      background: rgba(255, 255, 255, 0.16);
      border-radius: 999px;
    }

    .tool-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 10px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    }
    .tool-row:last-child { border-bottom: none; }
    .tool-info { min-width: 0; flex: 1; }
    .tool-name {
      font-weight: 600;
      font-size: 11.5px;
      font-family: var(--vscode-editor-font-family, monospace);
      color: #e2e8f0;
    }
    .tool-desc { color: var(--muted); font-size: 10.5px; margin-top: 2px; line-height: 1.35; }

    .switch { position: relative; display: inline-block; width: 34px; height: 18px; flex-shrink: 0; }
    .switch input { opacity: 0; width: 0; height: 0; }
    .slider {
      position: absolute; cursor: pointer; inset: 0;
      background: rgba(255, 255, 255, 0.16);
      border: 1px solid rgba(255, 255, 255, 0.15);
      transition: 0.18s; border-radius: 999px;
    }
    .slider:before {
      position: absolute; content: ""; height: 12px; width: 12px; left: 2px; bottom: 2px;
      background: #f8fafc; transition: 0.18s; border-radius: 50%;
    }
    input:checked + .slider {
      background: var(--accent-grad);
      border-color: rgba(255, 255, 255, 0.25);
    }
    input:checked + .slider:before { transform: translateX(16px); }

    .server-card {
      background: rgba(255, 255, 255, 0.045);
      backdrop-filter: blur(16px);
      border: 1px solid rgba(255, 255, 255, 0.11);
      border-radius: 12px;
      margin-bottom: 8px;
      overflow: hidden;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.1);
    }
    .server-head {
      padding: 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .server-meta { min-width: 0; flex: 1; }
    .server-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
    .server-body {
      border-top: 1px solid rgba(255, 255, 255, 0.08);
      padding: 8px 10px;
      max-height: 270px;
      overflow-y: auto;
      background: rgba(7, 9, 17, 0.4);
    }

    .err-banner {
      background: rgba(239, 68, 68, 0.15);
      backdrop-filter: blur(12px);
      border: 1px solid rgba(248, 113, 113, 0.4);
      color: #fecaca;
      padding: 8px 10px;
      border-radius: 10px;
      font-size: 11px;
      margin-bottom: 10px;
    }
    .audit-item {
      padding: 8px 10px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
      font-size: 11px;
      cursor: pointer;
    }
    .audit-item:hover { background: rgba(255, 255, 255, 0.03); }
    .audit-item:last-child { border-bottom: none; }
    .audit-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .audit-detail {
      margin-top: 6px;
      padding: 6px 8px;
      border-radius: 7px;
      background: rgba(7, 9, 17, 0.72);
      border: 1px solid rgba(255, 255, 255, 0.08);
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 10.5px;
      color: #cbd5e1;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .badge-ok { color: #6ee7b7; border-color: rgba(52,211,153,0.35); background: rgba(52,211,153,0.12); }
    .badge-err { color: #fecaca; border-color: rgba(248,113,113,0.4); background: rgba(239,68,68,0.16); }
    .badge-warn { color: #fde68a; border-color: rgba(251,191,36,0.4); background: rgba(251,191,36,0.14); }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div class="ambient-bg">
    <div class="orb orb-1"></div>
    <div class="orb orb-2"></div>
    <div class="orb orb-3"></div>
  </div>

  <div class="shell">
    <div class="glass">
      <div class="row between" style="margin-bottom:8px">
        <div class="row">
          <span class="brand-title">AI MCP Bridge</span>
          <span class="pill-badge"><span id="statusDot" class="dot"></span><span id="statusLabel">Stopped</span></span>
        </div>
        <div class="row">
          <button id="btnStartStop" class="primary sm">Start</button>
          <button id="btnRestart" class="sm">Restart</button>
          <button id="btnOpenTab" class="sm" title="Open in Editor Tab">Tab</button>
        </div>
      </div>
      <div class="row between">
        <span class="pill-badge" id="workspaceBadge">Workspace: -</span>
        <span class="pill-badge" id="exposedBadge">0 tools exposed</span>
      </div>
    </div>

    <div id="errorBanner" class="err-banner hidden"></div>

    <div class="tabs">
      <button class="tab-btn active" data-tab="connect">Connect</button>
      <button class="tab-btn" data-tab="tools">Tools</button>
      <button class="tab-btn" data-tab="hub">MCP Hub</button>
      <button class="tab-btn" data-tab="skills">Skills</button>
      <button class="tab-btn" data-tab="activity">Activity</button>
    </div>

    <!-- TAB 1: CONNECT -->
    <div id="tab-connect">
      <div class="glass">
        <div class="card-title">Endpoints &amp; Remote Access</div>
        <div class="muted" style="margin-bottom:6px">Local HTTP endpoint (connect via your preferred tunnel or reverse proxy):</div>
        <div class="mono-box" id="localUrlBox">-</div>
        <div class="row" style="margin-bottom:10px">
          <button class="sm copy-btn" id="copyLocalUrl">Copy Local URL</button>
          <button class="sm copy-btn" id="copyLocalWithToken">Copy Local + Token</button>
          <button class="sm copy-btn" id="copyClientJson">Copy Client JSON</button>
        </div>

        <label class="field">Public Endpoint URL (Optional)</label>
        <div class="row nowrap">
          <input id="publicUrlInput" type="text" placeholder="https://mcp.yourdomain.com" style="flex:1" />
          <button id="savePublicUrl" class="sm primary">Save</button>
        </div>
        <div id="publicUrlSection" class="hidden" style="margin-top:9px">
          <div id="httpWarnTip" class="muted hidden" style="color:#fbbf24;margin-bottom:6px">
            Remote AI clients (ChatGPT / Claude) require <strong>https://</strong> rather than http://.
          </div>
          <div class="mono-box" id="publicUrlBox">-</div>
          <div class="row">
            <button class="sm primary copy-btn" id="copyPublicWithToken">Copy Public + Token</button>
            <button class="sm copy-btn" id="copyPublicUrl">Copy Public Base</button>
          </div>
        </div>
      </div>

      <div class="glass">
        <div class="card-title">Security &amp; Server Controls</div>
        <div class="row between" style="margin-bottom:10px">
          <span class="muted" style="color:var(--text);font-weight:600">Permission Mode</span>
          <div class="pill-group" id="modePills">
            <button class="pill" data-mode="turbo">Turbo</button>
            <button class="pill" data-mode="ask">Ask</button>
            <button class="pill" data-mode="strict">Strict</button>
            <button class="pill" data-mode="read-only">Read-Only</button>
          </div>
        </div>
        <div class="muted" id="modeHint" style="margin:-4px 0 10px"></div>
        <div class="row between" style="margin-bottom:10px">
          <div>
            <label class="field" style="margin-top:0">HTTP Port</label>
            <div class="row nowrap">
              <input id="portInput" type="number" min="1" max="65535" style="width:96px" />
              <button id="savePort" class="sm">Apply</button>
            </div>
          </div>
          <div style="text-align:right">
            <label class="field" style="margin-top:0">Require Auth Token</label>
            <label class="switch">
              <input id="authToggle" type="checkbox" />
              <span class="slider"></span>
            </label>
          </div>
        </div>
        <label class="field">Bearer / Query Auth Token</label>
        <div class="row nowrap">
          <input id="tokenInput" type="password" readonly style="flex:1" />
          <button id="toggleTokenVis" class="sm">Show</button>
          <button id="copyToken" class="sm copy-btn">Copy</button>
          <button id="rotateToken" class="sm danger">Rotate</button>
        </div>
        <div class="muted" style="margin-top:6px">Rotate also disconnects every OAuth client below.</div>
        <div class="row between" style="margin-top:10px">
          <div>
            <span class="muted" style="color:var(--text);font-weight:600">Allow token in URL (?token=)</span>
            <div class="muted">Needed only for clients without OAuth. URLs end up in proxy logs, so prefer OAuth.</div>
          </div>
          <label class="switch">
            <input id="queryTokenToggle" type="checkbox" />
            <span class="slider"></span>
          </label>
        </div>
      </div>

      <div class="glass">
        <div class="card-title">Connected OAuth Clients</div>
        <div class="muted" style="margin-bottom:8px">Apps that connected through the OAuth consent page. Each has its own revocable token.</div>
        <div id="oauthClientList"></div>
      </div>
    </div>

    <!-- TAB 2: BUILT-IN TOOLS -->
    <div id="tab-tools" class="hidden">
      <div class="glass">
        <div class="row nowrap" style="margin-bottom:8px">
          <input id="toolSearch" type="text" placeholder="Filter built-in tools..." style="flex:1" />
          <button id="enableVisibleTools" class="sm">Enable All</button>
          <button id="disableVisibleTools" class="sm">Disable All</button>
        </div>
        <div id="categoryChips" class="pill-group" style="margin-bottom:9px"></div>
        <div id="builtinToolList" class="scroll-box"></div>
      </div>
    </div>

    <!-- TAB 3: LOCAL MCP HUB -->
    <div id="tab-hub" class="hidden">
      <div class="glass">
        <div class="row between" style="margin-bottom:6px">
          <div class="card-title" style="margin:0">Downstream MCP Config</div>
          <div class="row">
            <button id="importGeminiCfg" class="sm" title="Import from ~/.gemini/config/mcp_config.json">Import Local</button>
            <button id="refreshAllHub" class="sm">Refresh All</button>
          </div>
        </div>
        <div class="muted" style="margin-bottom:7px">
          Paste any standard <code>{"mcpServers": {...}}</code> config. Connected servers are exposed token-efficiently through <code>tool_discovery</code> (3 tools).
        </div>
        <textarea id="hubJsonInput" spellcheck="false" placeholder='{\n  "mcpServers": {\n    "server-name": { "command": "npx", "args": ["-y", "..."] }\n  }\n}'></textarea>
        <div class="row between" style="margin-top:8px">
          <span class="muted" id="hubSummaryText">0 servers connected</span>
          <button id="saveHubConfig" class="primary sm">Save &amp; Connect</button>
        </div>
      </div>

      <div id="hubServersList"></div>
    </div>

    <!-- TAB 4: SKILLS -->
    <div id="tab-skills" class="hidden">
      <div class="glass">
        <div class="row between" style="margin-bottom:8px">
          <div class="card-title" style="margin:0">Skill Folders</div>
          <button id="reloadSkillsBtn" class="xs">Reload</button>
        </div>
        <div class="muted" style="margin-bottom:7px;font-size:10.5px">
          Workspace <code>.agents/skills</code> is auto-detected. Add extra skill directories below; external AIs browse them progressively via <code>load_skill</code> and <code>get_skill</code>.
        </div>
        <div class="row nowrap" style="margin-bottom:8px">
          <input id="skillRootInput" type="text" style="flex:1" placeholder="Path to skills folder (e.g. C:\\Users\\...\\.gemini\\config\\skills)" />
          <button id="addSkillRootBtn" class="primary sm">Add</button>
        </div>
        <div id="skillRootsList"></div>
      </div>

      <div class="glass">
        <div class="row between" style="margin-bottom:8px">
          <div class="card-title" style="margin:0">Discovered Skills</div>
          <span class="muted" id="skillsSummaryText">0 enabled</span>
        </div>
        <div class="row nowrap" style="margin-bottom:8px">
          <input id="skillSearch" type="text" style="flex:1" placeholder="Search skills..." />
        </div>
        <div id="skillsList" class="scroll-box"></div>
      </div>
    </div>

    <!-- TAB 5: ACTIVITY -->
    <div id="tab-activity" class="hidden">
      <div class="glass">
        <div class="row between" style="margin-bottom:8px">
          <div class="card-title" style="margin:0">Live Request Activity</div>
          <div class="row">
            <button id="filterErrorsBtn" class="xs">Errors Only</button>
            <button id="openDebugLog" class="xs primary">Open .log</button>
            <button id="copyLogPath" class="xs">Copy Path</button>
            <button id="clearAudit" class="xs danger">Clear</button>
          </div>
        </div>
        <div class="muted" style="margin-bottom:7px;font-size:10.5px" id="debugLogPathLabel">Click any entry to inspect args &amp; response.</div>
        <div id="auditList" class="scroll-box"></div>
      </div>
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let state = null;
    let activeTab = "connect";
    let activeCategory = "All";
    let tokenVisible = false;
    let expandedServers = new Set();
    let expandedAudit = new Set();
    let errorsOnlyAudit = false;
    let hubToolSearch = {};
    let hubDirty = false;

    const $ = (id) => document.getElementById(id);

    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeTab = btn.dataset.tab;
        document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
        ["connect", "tools", "hub", "skills", "activity"].forEach((t) => {
          $("tab-" + t).classList.toggle("hidden", t !== activeTab);
        });
      });
    });

    $("btnStartStop").onclick = () => vscode.postMessage({ type: state?.running ? "stop" : "start" });
    $("btnRestart").onclick = () => vscode.postMessage({ type: "restart" });
    $("btnOpenTab").onclick = () => vscode.postMessage({ type: "openInTab" });

    $("savePublicUrl").onclick = () => vscode.postMessage({ type: "setPublicBaseUrl", value: $("publicUrlInput").value });
    $("savePort").onclick = () => vscode.postMessage({ type: "setPort", value: Number($("portInput").value) });
    $("authToggle").onchange = () => vscode.postMessage({ type: "setRequireAuth", value: $("authToggle").checked });
    $("toggleTokenVis").onclick = () => {
      tokenVisible = !tokenVisible;
      $("tokenInput").type = tokenVisible ? "text" : "password";
      $("toggleTokenVis").textContent = tokenVisible ? "Hide" : "Show";
    };

    $("copyToken").onclick = () => flashCopy($("copyToken"), state?.token || "");
    $("rotateToken").onclick = () => vscode.postMessage({ type: "rotateToken" });
    $("queryTokenToggle").onchange = () => vscode.postMessage({ type: "setAllowQueryToken", value: $("queryTokenToggle").checked });
    $("copyLocalUrl").onclick = () => flashCopy($("copyLocalUrl"), localEndpoint());
    $("copyLocalWithToken").onclick = () => flashCopy($("copyLocalWithToken"), withToken(localEndpoint()));
    $("copyPublicUrl").onclick = () => flashCopy($("copyPublicUrl"), publicEndpoint());
    $("copyPublicWithToken").onclick = () => flashCopy($("copyPublicWithToken"), withToken(publicEndpoint()));
    $("copyClientJson").onclick = () => {
      const target = state?.publicBaseUrl ? withToken(publicEndpoint()) : withToken(localEndpoint());
      flashCopy($("copyClientJson"), JSON.stringify({ mcpServers: { "ai-mcp-bridge": { url: target } } }, null, 2));
    };

    $("toolSearch").oninput = renderTools;
    $("enableVisibleTools").onclick = () => bulkToggleTools(true);
    $("disableVisibleTools").onclick = () => bulkToggleTools(false);

    $("hubJsonInput").addEventListener("input", () => { hubDirty = true; });
    $("saveHubConfig").onclick = () => {
      hubDirty = false;
      vscode.postMessage({ type: "saveHubConfig", rawJson: $("hubJsonInput").value });
    };
    $("refreshAllHub").onclick = () => vscode.postMessage({ type: "refreshHub" });
    $("importGeminiCfg").onclick = () => {
      hubDirty = false;
      vscode.postMessage({ type: "importGeminiConfig" });
    };
    $("addSkillRootBtn").onclick = () => {
      const val = $("skillRootInput").value.trim();
      if (!val) return;
      $("skillRootInput").value = "";
      vscode.postMessage({ type: "addSkillRoot", path: val });
    };
    $("reloadSkillsBtn").onclick = () => vscode.postMessage({ type: "reloadSkills" });
    $("skillSearch").oninput = renderSkills;
    $("clearAudit").onclick = () => vscode.postMessage({ type: "clearAudit" });
    $("openDebugLog").onclick = () => vscode.postMessage({ type: "openDebugLog" });
    $("copyLogPath").onclick = () => flashCopy($("copyLogPath"), state?.debugLogPath || "");
    $("filterErrorsBtn").onclick = () => {
      errorsOnlyAudit = !errorsOnlyAudit;
      $("filterErrorsBtn").classList.toggle("primary", errorsOnlyAudit);
      renderAudit();
    };

    document.querySelectorAll("#modePills .pill").forEach((pill) => {
      pill.onclick = () => vscode.postMessage({ type: "setPermissionMode", value: pill.dataset.mode });
    });

    function flashCopy(btn, text) {
      if (!text) return;
      vscode.postMessage({ type: "copy", text });
      const prev = btn.textContent;
      btn.textContent = "Copied!";
      setTimeout(() => { btn.textContent = prev; }, 1200);
    }

    function localEndpoint() {
      return state ? "http://" + state.host + ":" + state.port + "/mcp" : "";
    }
    function publicEndpoint() {
      if (!state?.publicBaseUrl) return "";
      return state.publicBaseUrl.replace(/\\/+$/, "") + "/mcp";
    }
    function withToken(base) {
      if (!base) return "";
      if (!state?.requireAuth || !state?.token) return base;
      return base + "?token=" + encodeURIComponent(state.token);
    }

    function filteredTools() {
      if (!state) return [];
      const q = $("toolSearch").value.trim().toLowerCase();
      return state.toolDefinitions.filter((t) => {
        if (activeCategory !== "All" && t.category !== activeCategory) return false;
        if (q && !t.name.toLowerCase().includes(q) && !t.description.toLowerCase().includes(q)) return false;
        return true;
      });
    }

    function bulkToggleTools(enable) {
      const updates = {};
      for (const t of filteredTools()) {
        updates[t.name] = enable ? "always_allow" : "blocked";
      }
      vscode.postMessage({ type: "setToolsBulk", updates });
    }

    function render() {
      if (!state) return;
      const dot = $("statusDot");
      dot.className = "dot " + (state.running ? "ok" : "err");
      $("statusLabel").textContent = state.running ? "Live :" + state.port : "Stopped";
      $("btnStartStop").textContent = state.running ? "Stop" : "Start";
      $("exposedBadge").textContent = state.exposedToolCount + " tools exposed";

      $("workspaceBadge").textContent = state.workspaces.length
        ? "Workspace: " + state.workspaces.map((w) => w.name).join(", ")
        : "Workspace: (none)";

      if (state.lastError) {
        $("errorBanner").textContent = state.lastError;
        $("errorBanner").classList.remove("hidden");
      } else {
        $("errorBanner").classList.add("hidden");
      }

      $("localUrlBox").textContent = localEndpoint();
      if (document.activeElement !== $("publicUrlInput")) {
        $("publicUrlInput").value = state.publicBaseUrl || "";
      }
      if (state.publicBaseUrl) {
        $("publicUrlSection").classList.remove("hidden");
        $("publicUrlBox").textContent = withToken(publicEndpoint());
        const isPlainHttpRemote =
          /^http:\\/\\//i.test(state.publicBaseUrl) &&
          !/^http:\\/\\/(127\\.0\\.0\\.1|localhost)\\b/i.test(state.publicBaseUrl);
        $("httpWarnTip").classList.toggle("hidden", !isPlainHttpRemote);
      } else {
        $("publicUrlSection").classList.add("hidden");
        $("httpWarnTip").classList.add("hidden");
      }

      if (document.activeElement !== $("portInput")) {
        $("portInput").value = String(state.port);
      }
      $("authToggle").checked = state.requireAuth;
      $("tokenInput").value = state.token || "";
      document.querySelectorAll("#modePills .pill").forEach((p) => {
        p.classList.toggle("active", p.dataset.mode === state.permissionMode);
      });
      $("modeHint").textContent = MODE_HINTS[state.permissionMode] || "";
      $("queryTokenToggle").checked = state.allowQueryToken;
      renderOAuthClients();

      renderCategories();
      renderTools();
      renderHub();
      renderSkills();
      renderAudit();
    }

    const MODE_HINTS = {
      turbo: "Fully autonomous: every enabled tool runs without asking. Use only with a token you trust.",
      ask: "Routine reads/edits run; shell commands, deletes, moves and sensitive files ask you in VS Code first.",
      strict: "Only tools set to 'always allow' run; risky actions are refused.",
      "read-only": "Only read and inspect tools run. Nothing can be changed.",
    };

    function renderOAuthClients() {
      const list = $("oauthClientList");
      list.innerHTML = "";
      const clients = state.oauthClients || [];
      if (!clients.length) {
        list.innerHTML = '<div class="muted">No OAuth clients connected.</div>';
        return;
      }
      for (const c of clients) {
        const row = document.createElement("div");
        row.className = "tool-row";
        row.innerHTML =
          '<div class="tool-info"><div class="tool-name">' + esc(c.clientName || "MCP Client") +
          ' <span class="muted">' + esc(c.redirectHosts.join(", ")) + '</span></div>' +
          '<div class="tool-desc">Connected ' + esc(new Date(c.createdAt).toLocaleString()) +
          ' · ' + c.activeTokens + ' active token(s)</div></div>';
        const btn = document.createElement("button");
        btn.className = "sm danger";
        btn.textContent = "Revoke";
        btn.onclick = () => vscode.postMessage({ type: "revokeOAuthClient", clientId: c.clientId });
        row.appendChild(btn);
        list.appendChild(row);
      }
    }

    function renderCategories() {
      const cats = ["All", ...new Set(state.toolDefinitions.map((t) => t.category))];
      const el = $("categoryChips");
      el.innerHTML = "";
      for (const cat of cats) {
        const b = document.createElement("button");
        b.className = "pill" + (cat === activeCategory ? " active" : "");
        b.textContent = cat;
        b.onclick = () => { activeCategory = cat; renderCategories(); renderTools(); };
        el.appendChild(b);
      }
    }

    function renderTools() {
      const list = $("builtinToolList");
      list.innerHTML = "";
      for (const t of filteredTools()) {
        const enabled = state.toolPermissions[t.name] !== "blocked";
        const row = document.createElement("div");
        row.className = "tool-row";
        row.innerHTML =
          '<div class="tool-info"><div class="tool-name">' + esc(t.name) +
          ' <span class="muted">[' + esc(t.category) + ']</span></div>' +
          '<div class="tool-desc">' + esc(t.description) + '</div></div>';
        const sw = document.createElement("label");
        sw.className = "switch";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = enabled;
        cb.onchange = () => vscode.postMessage({ type: "setToolEnabled", toolName: t.name, enabled: cb.checked });
        const sl = document.createElement("span");
        sl.className = "slider";
        sw.appendChild(cb);
        sw.appendChild(sl);
        row.appendChild(sw);
        list.appendChild(row);
      }
    }

    function renderHub() {
      if (!hubDirty && document.activeElement !== $("hubJsonInput")) {
        $("hubJsonInput").value = state.hub.rawConfigJson || "";
      }
      $("hubSummaryText").textContent =
        state.hub.totalEnabledServers + " / " + state.hub.servers.length + " connected · " +
        state.hub.totalEnabledTools + " / " + state.hub.totalTools + " downstream tools";

      const container = $("hubServersList");
      container.innerHTML = "";

      for (const srv of state.hub.servers) {
        const box = document.createElement("div");
        box.className = "server-card";

        const head = document.createElement("div");
        head.className = "server-head";

        const dotClass = srv.status === "connected" ? "ok" : srv.status === "connecting" ? "warn" : srv.status === "error" ? "err" : "";
        const left = document.createElement("div");
        left.className = "server-meta";
        left.innerHTML =
          '<div class="row" style="gap:6px"><span class="dot ' + dotClass + '"></span><strong>' + esc(srv.name) + '</strong>' +
          '<span class="pill-badge" style="padding:2px 7px;font-size:10px">' + esc(srv.transport) + '</span></div>' +
          '<div class="muted" style="margin-top:3px">' + esc(srv.status) +
          (srv.tools.length ? ' · ' + srv.enabledToolCount + '/' + srv.tools.length + ' tools' : '') + '</div>' +
          (srv.error ? '<div class="muted" style="color:#fecaca;margin-top:3px">' + esc(srv.error) + '</div>' : '');

        const right = document.createElement("div");
        right.className = "server-actions";

        const btnExpand = document.createElement("button");
        btnExpand.className = "xs";
        const isOpen = expandedServers.has(srv.name);
        btnExpand.textContent = isOpen ? "Hide" : "Tools";
        btnExpand.onclick = () => {
          if (expandedServers.has(srv.name)) expandedServers.delete(srv.name);
          else expandedServers.add(srv.name);
          renderHub();
        };

        const btnRef = document.createElement("button");
        btnRef.className = "xs";
        btnRef.textContent = "Refresh";
        btnRef.onclick = () => vscode.postMessage({ type: "refreshHubServer", serverName: srv.name });

        const sw = document.createElement("label");
        sw.className = "switch";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = srv.enabled;
        cb.onchange = () => vscode.postMessage({ type: "setHubServerEnabled", serverName: srv.name, enabled: cb.checked });
        const sl = document.createElement("span");
        sl.className = "slider";
        sw.appendChild(cb);
        sw.appendChild(sl);

        right.appendChild(btnExpand);
        right.appendChild(btnRef);
        right.appendChild(sw);
        head.appendChild(left);
        head.appendChild(right);
        box.appendChild(head);

        if (isOpen) {
          const body = document.createElement("div");
          body.className = "server-body";
          if (srv.tools.length === 0) {
            body.innerHTML = '<div class="muted">No tools discovered yet.' +
              (srv.recentLogs.length ? '<pre style="white-space:pre-wrap;margin:6px 0 0;font-size:10px">' + esc(srv.recentLogs.slice(-8).join("\\n")) + '</pre>' : '') + '</div>';
          } else {
            const controls = document.createElement("div");
            controls.className = "row nowrap";
            controls.style.marginBottom = "6px";

            const search = document.createElement("input");
            search.type = "text";
            search.placeholder = "Filter " + srv.tools.length + " tools...";
            search.value = hubToolSearch[srv.name] || "";
            search.style.flex = "1";
            search.oninput = () => {
              hubToolSearch[srv.name] = search.value;
              renderServerToolRows(rowsWrap, srv);
            };

            const bAll = document.createElement("button");
            bAll.className = "xs";
            bAll.textContent = "All";
            bAll.onclick = () => vscode.postMessage({ type: "setAllHubToolsEnabled", serverName: srv.name, enabled: true });

            const bNone = document.createElement("button");
            bNone.className = "xs";
            bNone.textContent = "None";
            bNone.onclick = () => vscode.postMessage({ type: "setAllHubToolsEnabled", serverName: srv.name, enabled: false });

            controls.appendChild(search);
            controls.appendChild(bAll);
            controls.appendChild(bNone);
            body.appendChild(controls);

            const rowsWrap = document.createElement("div");
            renderServerToolRows(rowsWrap, srv);
            body.appendChild(rowsWrap);
          }
          box.appendChild(body);
        }
        container.appendChild(box);
      }
    }

    function renderServerToolRows(wrap, srv) {
      const q = (hubToolSearch[srv.name] || "").trim().toLowerCase();
      const matched = q
        ? srv.tools.filter((t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q))
        : srv.tools;

      wrap.innerHTML = "";
      for (const tool of matched) {
        const trow = document.createElement("div");
        trow.className = "tool-row";
        trow.innerHTML =
          '<div class="tool-info"><div class="tool-name">' + esc(tool.name) + '</div>' +
          '<div class="tool-desc">' + esc(tool.description) + '</div></div>';
        const tsw = document.createElement("label");
        tsw.className = "switch";
        const tcb = document.createElement("input");
        tcb.type = "checkbox";
        tcb.checked = tool.enabled;
        tcb.onchange = () => vscode.postMessage({ type: "setHubToolEnabled", serverName: srv.name, toolName: tool.name, enabled: tcb.checked });
        const tsl = document.createElement("span");
        tsl.className = "slider";
        tsw.appendChild(tcb);
        tsw.appendChild(tsl);
        trow.appendChild(tsw);
        wrap.appendChild(trow);
      }
    }

    function renderAudit() {
      const list = $("auditList");
      if (state.debugLogPath) {
        $("debugLogPathLabel").textContent = "Trace log: " + state.debugLogPath + " (click row to expand)";
      }
      let records = state.audit.slice().reverse();
      if (errorsOnlyAudit) {
        records = records.filter((a) => a.result !== "ALLOWED");
      }
      if (!records.length) {
        list.innerHTML = '<div class="tool-row muted">' + (errorsOnlyAudit ? 'No errors recorded.' : 'No requests recorded yet.') + '</div>';
        return;
      }
      list.innerHTML = "";
      for (const a of records) {
        const key = a.timestamp + "|" + a.operation;
        const isOpen = expandedAudit.has(key);
        const badgeCls = a.result === "ALLOWED" ? "badge-ok" : a.result === "DENIED" ? "badge-warn" : "badge-err";

        const item = document.createElement("div");
        item.className = "audit-item";
        item.onclick = () => {
          if (expandedAudit.has(key)) expandedAudit.delete(key);
          else expandedAudit.add(key);
          renderAudit();
        };

        const head = document.createElement("div");
        head.className = "audit-head";
        head.innerHTML =
          '<div class="tool-info"><strong class="tool-name">' + esc(a.operation) + '</strong> ' +
          (a.path ? '<span class="muted">' + esc(a.path) + '</span>' : '') +
          '<div class="muted">' + esc(a.client || "client") + ' · ' + esc(a.timestamp.slice(11, 19)) + '</div></div>' +
          '<span class="pill-badge ' + badgeCls + '" style="font-size:10px">' + esc(a.result) +
          (a.durationMs !== undefined ? ' · ' + a.durationMs + 'ms' : '') + '</span>';

        item.appendChild(head);
        if (isOpen) {
          const detail = document.createElement("div");
          detail.className = "audit-detail";
          const lines = [];
          if (a.detail) lines.push("code: " + a.detail);
          if (a.argsSummary) lines.push("args: " + a.argsSummary);
          if (a.responseSummary) lines.push("resp: " + a.responseSummary);
          if (!lines.length) lines.push("(no extra trace payload)");
          detail.textContent = lines.join("\\n");
          item.appendChild(detail);
        }
        list.appendChild(item);
      }
    }

    function esc(s) {
      return String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
    }

    function renderSkills() {
      const snap = state?.skills || { roots: [], skills: [], totalCount: 0, enabledCount: 0 };
      const rootsEl = $("skillRootsList");
      rootsEl.innerHTML = "";

      if (!snap.roots.length) {
        rootsEl.innerHTML = '<div class="muted" style="font-size:11px">No workspace <code>.agents/skills</code> or custom skill folders added yet.</div>';
      } else {
        for (const r of snap.roots) {
          const row = document.createElement("div");
          row.className = "tool-row";

          const info = document.createElement("div");
          info.className = "tool-info";
          info.innerHTML =
            '<div class="row" style="gap:6px"><strong class="tool-name">' + esc(r.path) + '</strong>' +
            '<span class="pill-badge" style="font-size:10px">' + esc(r.kind) + '</span>' +
            (r.exists
              ? '<span class="pill-badge badge-ok" style="font-size:10px">' + r.skillCount + ' skills</span>'
              : '<span class="pill-badge badge-err" style="font-size:10px">missing</span>') +
            '</div>';
          row.appendChild(info);

          if (r.kind === "custom") {
            const btnRm = document.createElement("button");
            btnRm.className = "xs danger";
            btnRm.textContent = "Remove";
            btnRm.onclick = () => vscode.postMessage({ type: "removeSkillRoot", path: r.path });
            row.appendChild(btnRm);
          }
          rootsEl.appendChild(row);
        }
      }

      $("skillsSummaryText").textContent = snap.enabledCount + " / " + snap.totalCount + " enabled";
      const q = ($("skillSearch").value || "").trim().toLowerCase();
      const filtered = snap.skills.filter((s) =>
        !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)
      );

      const list = $("skillsList");
      list.innerHTML = "";
      if (!filtered.length) {
        list.innerHTML = '<div class="tool-row muted">No skills match the filter.</div>';
        return;
      }

      for (const s of filtered) {
        const row = document.createElement("div");
        row.className = "tool-row";

        const info = document.createElement("div");
        info.className = "tool-info";
        info.innerHTML =
          '<div class="row" style="gap:6px"><strong class="tool-name">' + esc(s.name) + '</strong>' +
          '<span class="pill-badge" style="font-size:10px">' + esc(s.source) + '</span>' +
          (s.companionFilesCount > 0 ? '<span class="muted" style="font-size:10px">+' + s.companionFilesCount + ' files</span>' : '') +
          '</div>' +
          '<div class="muted" style="font-size:10.5px;margin-top:2px">' + esc(s.description || "No description") + '</div>';

        const sw = document.createElement("label");
        sw.className = "switch";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = s.enabled;
        cb.onchange = () => vscode.postMessage({ type: "setSkillEnabled", name: s.name, enabled: cb.checked });
        const sl = document.createElement("span");
        sl.className = "slider";
        sw.appendChild(cb);
        sw.appendChild(sl);

        row.appendChild(info);
        row.appendChild(sw);
        list.appendChild(row);
      }
    }

    window.addEventListener("message", (ev) => {
      if (ev.data?.type === "state") {
        state = ev.data.state;
        render();
      }
    });
    vscode.postMessage({ type: "ready" });
  </script>
</body>
</html>`;
}
