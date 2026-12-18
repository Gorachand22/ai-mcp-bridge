// AI MCP Bridge Control Center webview script (runs inside the VS Code webview sandbox).
"use strict";
(() => {
  const vscode = acquireVsCodeApi();
  const TABS = ["connect", "tools", "hub", "skills", "activity"];
  let state = null;
  let activeTab = "connect";
  let activeCategory = "All";
  let tokenVisible = false;
  const expandedServers = new Set();
  const expandedAudit = new Set();
  let errorsOnlyAudit = false;
  const hubToolSearch = {};
  let hubDirty = false;
  // Entry animations run only for things that newly appear, not on every state push.
  const seenServers = new Set();
  let justToggled = null;
  const lastStats = {};

  const $ = (id) => document.getElementById(id);
  const svg = (icon, cls = "ic") => '<svg class="' + cls + '"><use href="#' + icon + '"/></svg>';

  // ---------- Tabs ----------
  function moveIndicator() {
    const active = document.querySelector(".tab-btn.active");
    const ind = $("tabIndicator");
    if (!active || !ind) return;
    ind.style.width = active.offsetWidth + "px";
    ind.style.transform = "translateX(" + (active.offsetLeft - 4) + "px)";
  }
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.tab === activeTab) return;
      activeTab = btn.dataset.tab;
      document.querySelectorAll(".tab-btn").forEach((b) => {
        b.classList.toggle("active", b === btn);
        b.setAttribute("aria-selected", String(b === btn));
      });
      TABS.forEach((t) => $("tab-" + t).classList.toggle("hidden", t !== activeTab));
      moveIndicator();
    });
  });
  window.addEventListener("resize", moveIndicator);
  requestAnimationFrame(moveIndicator);

  // ---------- Copy helpers ----------
  let toastTimer;
  function toast(text) {
    const el = $("toast");
    el.innerHTML = svg("i-check") + "<span></span>";
    el.querySelector("span").textContent = text;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 1600);
  }
  function copy(btn, text, label) {
    if (!text) return;
    vscode.postMessage({ type: "copy", text });
    toast(label || "Copied");
    if (!btn) return;
    const use = btn.querySelector("use");
    const prevIcon = use ? use.getAttribute("href") : null;
    btn.classList.add("copied");
    if (use && prevIcon === "#i-copy") use.setAttribute("href", "#i-check");
    setTimeout(() => {
      btn.classList.remove("copied");
      if (use && prevIcon) use.setAttribute("href", prevIcon);
    }, 1300);
  }
  function iconButton(icon, title, onClick, extra = "") {
    const b = document.createElement("button");
    b.className = "icon-btn " + extra;
    b.title = title;
    b.setAttribute("aria-label", title);
    b.innerHTML = svg(icon);
    b.onclick = (ev) => { ev.stopPropagation(); onClick(b); };
    return b;
  }

  // ---------- Static controls ----------
  $("btnStartStop").onclick = () => vscode.postMessage({ type: state?.running ? "stop" : "start" });
  $("btnRestart").onclick = () => vscode.postMessage({ type: "restart" });
  $("btnOpenTab").onclick = () => vscode.postMessage({ type: "openInTab" });

  $("savePublicUrl").onclick = () => vscode.postMessage({ type: "setPublicBaseUrl", value: $("publicUrlInput").value });
  $("publicUrlInput").addEventListener("keydown", (e) => { if (e.key === "Enter") $("savePublicUrl").click(); });
  $("savePort").onclick = () => vscode.postMessage({ type: "setPort", value: Number($("portInput").value) });
  $("authToggle").onchange = () => vscode.postMessage({ type: "setRequireAuth", value: $("authToggle").checked });
  $("toggleTokenVis").onclick = () => {
    tokenVisible = !tokenVisible;
    $("tokenInput").type = tokenVisible ? "text" : "password";
    const label = tokenVisible ? "Hide token" : "Show token";
    $("toggleTokenVis").title = label;
    $("toggleTokenVis").setAttribute("aria-label", label);
    $("toggleTokenVis").querySelector("use").setAttribute("href", tokenVisible ? "#i-eye-off" : "#i-eye");
  };
  $("copyToken").onclick = () => copy($("copyToken"), state?.token || "", "Token copied");
  $("rotateToken").onclick = () => vscode.postMessage({ type: "rotateToken" });
  $("queryTokenToggle").onchange = () => vscode.postMessage({ type: "setAllowQueryToken", value: $("queryTokenToggle").checked });
  $("externalReadToggle").onchange = () => vscode.postMessage({ type: "setAllowExternalRead", value: $("externalReadToggle").checked });
  $("externalWriteToggle").onchange = () => vscode.postMessage({ type: "setAllowExternalWrite", value: $("externalWriteToggle").checked });
  $("refreshDrivesBtn").onclick = () => vscode.postMessage({ type: "refreshDrives" });

  $("copyLocalUrl").onclick = () => copy($("copyLocalUrl"), localEndpoint(), "Local URL copied");
  $("copyLocalWithToken").onclick = () => copy($("copyLocalWithToken"), withToken(localEndpoint()), "URL with token copied");
  $("copyPublicUrl").onclick = () => copy($("copyPublicUrl"), publicEndpoint(), "Connector URL copied");
  $("copyPublicWithToken").onclick = () => copy($("copyPublicWithToken"), withToken(publicEndpoint()), "URL with token copied");
  $("copyClientJson").onclick = () => {
    const target = state?.publicBaseUrl ? withToken(publicEndpoint()) : withToken(localEndpoint());
    copy($("copyClientJson"), JSON.stringify({ mcpServers: { "ai-mcp-bridge": { url: target } } }, null, 2), "Client JSON copied");
  };

  $("toolSearch").oninput = renderTools;
  $("enableVisibleTools").onclick = () => bulkToggleTools(true);
  $("disableVisibleTools").onclick = () => bulkToggleTools(false);

  $("hubJsonInput").addEventListener("input", () => { hubDirty = true; });
  $("hubJsonInput").addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); $("saveHubConfig").click(); }
  });
  $("copyHubJson").onclick = () => copy($("copyHubJson"), $("hubJsonInput").value, "Hub config copied");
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
  $("copyLogPath").onclick = () => copy($("copyLogPath"), state?.debugLogPath || "", "Log path copied");
  $("filterErrorsBtn").onclick = () => {
    errorsOnlyAudit = !errorsOnlyAudit;
    $("filterErrorsBtn").classList.toggle("primary", errorsOnlyAudit);
    renderAudit();
  };
  document.querySelectorAll("#modePills .pill").forEach((pill) => {
    pill.onclick = () => vscode.postMessage({ type: "setPermissionMode", value: pill.dataset.mode });
  });

  // ---------- Helpers ----------
  function localEndpoint() {
    return state ? "http://" + state.host + ":" + state.port + "/mcp" : "";
  }
  function publicEndpoint() {
    if (!state?.publicBaseUrl) return "";
    return state.publicBaseUrl.replace(/\/+$/, "") + "/mcp";
  }
  function withToken(base) {
    if (!base) return "";
    if (!state?.requireAuth || !state?.token) return base;
    return base + "?token=" + encodeURIComponent(state.token);
  }
  function esc(s) {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function setStat(id, value) {
    const el = $(id);
    const v = String(value);
    if (lastStats[id] !== undefined && lastStats[id] !== v) {
      el.classList.remove("bump");
      void el.offsetWidth;
      el.classList.add("bump");
    }
    lastStats[id] = v;
    el.textContent = v;
  }
  function makeSwitch(checked, onChange, label) {
    const sw = document.createElement("label");
    sw.className = "switch";
    sw.title = label || "";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = checked;
    if (label) cb.setAttribute("aria-label", label);
    cb.onchange = () => onChange(cb.checked);
    const sl = document.createElement("span");
    sl.className = "slider";
    sw.appendChild(cb);
    sw.appendChild(sl);
    sw.onclick = (ev) => ev.stopPropagation();
    return sw;
  }
  function emptyRow(text) {
    return '<div class="tool-row empty">' + esc(text) + "</div>";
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
    for (const t of filteredTools()) updates[t.name] = enable ? "always_allow" : "blocked";
    vscode.postMessage({ type: "setToolsBulk", updates });
  }

  // ---------- Render ----------
  const MODE_HINTS = {
    turbo: "Fully autonomous: every enabled tool runs without asking. Use only with clients you trust.",
    ask: "Reads and edits run freely; shell commands, deletes, moves and sensitive files ask you in VS Code first.",
    strict: "Only non-risky actions of always-allowed tools run; risky actions are refused.",
    "read-only": "Only read and inspect tools run. Nothing can be changed.",
  };

  function render() {
    if (!state) return;
    $("statusDot").className = "dot " + (state.running ? "ok" : "err");
    $("statusLabel").textContent = state.running ? "Live · :" + state.port : "Stopped";
    const ss = $("btnStartStop");
    ss.innerHTML = state.running ? svg("i-stop") + "<span>Stop</span>" : svg("i-play") + "<span>Start</span>";
    ss.classList.toggle("running", state.running);

    setStat("exposedBadge", state.exposedToolCount);
    setStat("statHub", state.hub.totalEnabledServers + "/" + state.hub.servers.length);
    setStat("statOauth", (state.oauthClients || []).length);
    setStat("statMode", state.permissionMode);

    const ws = state.workspaces.length ? state.workspaces.map((w) => w.name).join(", ") : "(none)";
    $("workspaceBadge").textContent = "Workspace: " + ws;
    $("workspaceBadge").title = state.workspaces.map((w) => w.path).join("\n") || "No folder open";

    if (state.lastError) {
      $("errorBanner").textContent = state.lastError;
      $("errorBanner").classList.remove("hidden");
    } else {
      $("errorBanner").classList.add("hidden");
    }

    $("localUrlBox").textContent = localEndpoint();
    if (document.activeElement !== $("publicUrlInput")) $("publicUrlInput").value = state.publicBaseUrl || "";
    if (state.publicBaseUrl) {
      $("publicUrlSection").classList.remove("hidden");
      // The token is never rendered on screen: copy buttons add it when needed.
      $("publicUrlBox").textContent = publicEndpoint();
      const plainHttpRemote = /^http:\/\//i.test(state.publicBaseUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)\b/i.test(state.publicBaseUrl);
      $("httpWarnTip").classList.toggle("hidden", !plainHttpRemote);
    } else {
      $("publicUrlSection").classList.add("hidden");
      $("httpWarnTip").classList.add("hidden");
    }

    if (document.activeElement !== $("portInput")) $("portInput").value = String(state.port);
    $("authToggle").checked = state.requireAuth;
    $("tokenInput").value = state.token || "";
    document.querySelectorAll("#modePills .pill").forEach((p) => p.classList.toggle("active", p.dataset.mode === state.permissionMode));
    $("modeHint").textContent = MODE_HINTS[state.permissionMode] || "";
    $("queryTokenToggle").checked = state.allowQueryToken;
    $("externalReadToggle").checked = Boolean(state.allowExternalRead);
    $("externalWriteToggle").checked = Boolean(state.allowExternalWrite);
    renderDriveScope();

    renderOAuthClients();
    renderCategories();
    renderTools();
    renderHub();
    renderSkills();
    renderAudit();
    moveIndicator();
  }

  function renderDriveScope() {
    const container = $("drivePills");
    const hint = $("driveScopeHint");
    if (!container || !hint) return;
    const allowed = Array.isArray(state.allowedDrives) && state.allowedDrives.length ? state.allowedDrives : ["*"];
    const isAll = allowed.includes("*");
    const drives = Array.isArray(state.availableDrives) ? state.availableDrives : [];
    container.innerHTML = "";

    const addPill = (id, label, titleText, active, onClick) => {
      const b = document.createElement("button");
      b.className = "pill" + (active ? " active" : "");
      b.dataset.drive = id;
      b.type = "button";
      b.textContent = label;
      if (titleText) b.title = titleText;
      b.setAttribute("aria-pressed", String(active));
      b.onclick = onClick;
      container.appendChild(b);
    };

    addPill("*", "All drives", "Allow all detected drives when external access is enabled", isAll, () => {
      vscode.postMessage({ type: "setAllowedDrives", value: ["*"] });
    });

    for (const d of drives) {
      const active = !isAll && allowed.includes(d.id);
      addPill(d.id, d.label, d.kind ? d.label + " (" + d.kind + ")" : d.label, active, () => {
        if (isAll) {
          vscode.postMessage({ type: "setAllowedDrives", value: [d.id] });
          return;
        }
        const next = active ? allowed.filter((x) => x !== d.id) : [...allowed, d.id];
        vscode.postMessage({ type: "setAllowedDrives", value: next.length ? next : ["*"] });
      });
    }

    const detectedList = drives.map((d) => d.label).join(", ");
    if (!state.allowExternalRead && !state.allowExternalWrite) {
      hint.textContent = detectedList
        ? "Detected drives: " + detectedList + ". Turn on Read or Write above to allow external access."
        : "Turn on Read or Write above to allow external access.";
    } else if (isAll) {
      hint.textContent = detectedList
        ? "All detected drives allowed (" + detectedList + "). Click a drive pill to lock access to specific drive(s)."
        : "All drives allowed.";
    } else {
      const formatted = allowed.map((id) => (id === "/" ? "/" : id + ":")).join(", ");
      hint.textContent = "Restricted to " + formatted + " only (other drives blocked). Click another drive to add or 'All drives' to reset.";
    }
  }

  function renderOAuthClients() {
    const list = $("oauthClientList");
    const clients = state.oauthClients || [];
    if (!clients.length) {
      list.innerHTML = emptyRow("No OAuth clients yet. Add the connector URL in ChatGPT or Claude.ai to connect one.");
      return;
    }
    list.innerHTML = "";
    for (const c of clients) {
      const row = document.createElement("div");
      row.className = "tool-row";
      row.innerHTML =
        '<div class="tool-info"><div class="tool-name">' + esc(c.clientName || "MCP client") +
        ' <span class="muted">' + esc(c.redirectHosts.join(", ")) + "</span></div>" +
        '<div class="tool-desc">Connected ' + esc(new Date(c.createdAt).toLocaleString()) +
        " · " + c.activeTokens + " active token(s)</div></div>";
      const btn = document.createElement("button");
      btn.className = "xs danger";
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
    const tools = filteredTools();
    if (!tools.length) {
      list.innerHTML = emptyRow("No tools match the filter.");
      return;
    }
    list.innerHTML = "";
    for (const t of tools) {
      const row = document.createElement("div");
      row.className = "tool-row";
      const effect = t.effect ? '<span class="tag tag-' + esc(t.effect) + '">' + esc(t.effect) + "</span>" : "";
      row.innerHTML =
        '<div class="tool-info"><div class="tool-name">' + esc(t.name) + effect +
        ' <span class="muted">' + esc(t.category) + "</span></div>" +
        '<div class="tool-desc">' + esc(t.description) + "</div></div>";
      const actions = document.createElement("div");
      actions.className = "tool-actions";
      actions.appendChild(iconButton("i-copy", "Copy tool name", (b) => copy(b, t.name, "Tool name copied"), "mini copy-name"));
      actions.appendChild(makeSwitch(state.toolPermissions[t.name] !== "blocked",
        (on) => vscode.postMessage({ type: "setToolEnabled", toolName: t.name, enabled: on }), "Enable " + t.name));
      row.appendChild(actions);
      list.appendChild(row);
    }
  }

  function serverConfigJson(name) {
    try {
      const cfg = JSON.parse(state.hub.rawConfigJson || "{}").mcpServers?.[name];
      return cfg ? JSON.stringify({ [name]: cfg }, null, 2) : "";
    } catch {
      return "";
    }
  }

  function renderHub() {
    if (!hubDirty && document.activeElement !== $("hubJsonInput")) $("hubJsonInput").value = state.hub.rawConfigJson || "";
    $("hubSummaryText").textContent =
      state.hub.totalEnabledServers + " / " + state.hub.servers.length + " connected · " +
      state.hub.totalEnabledTools + " / " + state.hub.totalTools + " tools";

    const container = $("hubServersList");
    container.innerHTML = "";
    if (!state.hub.servers.length) {
      container.innerHTML = '<div class="glass muted" style="text-align:center">No downstream servers yet. Paste a config above and press Save &amp; connect.</div>';
    }
    for (const srv of state.hub.servers) {
      const isOpen = expandedServers.has(srv.name);
      const box = document.createElement("div");
      box.className = "server-card status-" + srv.status + (isOpen ? " open" : "");
      if (seenServers.has(srv.name)) box.style.animation = "none";
      seenServers.add(srv.name);

      const head = document.createElement("div");
      head.className = "server-head";
      const dotClass = srv.status === "connected" ? "ok" : srv.status === "connecting" ? "warn" : srv.status === "error" ? "err" : "";
      const left = document.createElement("div");
      left.className = "server-meta";
      left.innerHTML =
        '<div class="row" style="gap:7px"><span class="dot ' + dotClass + '"></span><span class="server-name">' + esc(srv.name) + "</span>" +
        '<span class="pill-badge" style="padding:1px 7px;font-size:10px">' + esc(srv.transport) + "</span></div>" +
        '<div class="muted" style="margin-top:3px">' + esc(srv.status) +
        (srv.tools.length ? " · " + srv.enabledToolCount + "/" + srv.tools.length + " tools" : "") + "</div>" +
        (srv.error ? '<div class="server-error">' + esc(srv.error) + "</div>" : "");

      const right = document.createElement("div");
      right.className = "server-actions";
      right.appendChild(iconButton("i-copy", "Copy this server's config", (b) => copy(b, serverConfigJson(srv.name), srv.name + " config copied"), "mini"));
      right.appendChild(iconButton("i-refresh", "Reconnect", () => vscode.postMessage({ type: "refreshHubServer", serverName: srv.name }), "mini"));
      const btnExpand = document.createElement("button");
      btnExpand.className = "xs";
      btnExpand.innerHTML = svg("i-chevron", "ic chev") + "<span>Tools</span>";
      btnExpand.onclick = () => {
        if (expandedServers.has(srv.name)) expandedServers.delete(srv.name);
        else { expandedServers.add(srv.name); justToggled = "srv:" + srv.name; }
        renderHub();
      };
      right.appendChild(btnExpand);
      right.appendChild(makeSwitch(srv.enabled, (on) => vscode.postMessage({ type: "setHubServerEnabled", serverName: srv.name, enabled: on }), "Enable " + srv.name));

      head.appendChild(left);
      head.appendChild(right);
      box.appendChild(head);
      if (srv.status === "connecting") {
        const bar = document.createElement("div");
        bar.className = "connecting-bar";
        box.appendChild(bar);
      }

      if (isOpen) {
        const body = document.createElement("div");
        body.className = "server-body";
        if (justToggled !== "srv:" + srv.name) body.style.animation = "none";
        if (srv.tools.length === 0) {
          body.innerHTML = '<div class="muted">No tools discovered yet.' +
            (srv.recentLogs.length ? '<pre style="white-space:pre-wrap;margin:6px 0 0;font-size:10px">' + esc(srv.recentLogs.slice(-8).join("\n")) + "</pre>" : "") + "</div>";
        } else {
          const controls = document.createElement("div");
          controls.className = "row nowrap";
          controls.style.marginBottom = "7px";
          const search = document.createElement("input");
          search.type = "text";
          search.placeholder = "Filter " + srv.tools.length + " tools...";
          search.value = hubToolSearch[srv.name] || "";
          search.style.flex = "1";
          const rowsWrap = document.createElement("div");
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
          renderServerToolRows(rowsWrap, srv);
          body.appendChild(rowsWrap);
        }
        box.appendChild(body);
      }
      container.appendChild(box);
    }
    if (justToggled && justToggled.startsWith("srv:")) justToggled = null;
  }

  function renderServerToolRows(wrap, srv) {
    const q = (hubToolSearch[srv.name] || "").trim().toLowerCase();
    const matched = q ? srv.tools.filter((t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)) : srv.tools;
    wrap.innerHTML = matched.length ? "" : emptyRow("No tools match.");
    for (const tool of matched) {
      const trow = document.createElement("div");
      trow.className = "tool-row";
      trow.innerHTML = '<div class="tool-info"><div class="tool-name">' + esc(tool.name) + "</div>" +
        '<div class="tool-desc">' + esc(tool.description) + "</div></div>";
      const actions = document.createElement("div");
      actions.className = "tool-actions";
      actions.appendChild(iconButton("i-copy", "Copy tool name", (b) => copy(b, tool.name, "Tool name copied"), "mini copy-name"));
      actions.appendChild(makeSwitch(tool.enabled,
        (on) => vscode.postMessage({ type: "setHubToolEnabled", serverName: srv.name, toolName: tool.name, enabled: on }), "Enable " + tool.name));
      trow.appendChild(actions);
      wrap.appendChild(trow);
    }
  }

  function renderAudit() {
    const list = $("auditList");
    if (state.debugLogPath) $("debugLogPathLabel").textContent = "Trace log: " + state.debugLogPath;
    let records = state.audit.slice().reverse();
    if (errorsOnlyAudit) records = records.filter((a) => a.result !== "ALLOWED");
    if (!records.length) {
      list.innerHTML = emptyRow(errorsOnlyAudit ? "No errors recorded." : "No requests yet. Activity shows up here live.");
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
        if (window.getSelection && String(window.getSelection()).length) return;
        if (expandedAudit.has(key)) expandedAudit.delete(key);
        else { expandedAudit.add(key); justToggled = "audit:" + key; }
        renderAudit();
      };
      const head = document.createElement("div");
      head.className = "audit-head";
      head.innerHTML =
        '<div class="tool-info"><strong class="tool-name">' + esc(a.operation) + "</strong> " +
        (a.path ? '<span class="muted">' + esc(a.path) + "</span>" : "") +
        '<div class="muted">' + esc(a.client || "client") + " · " + esc(new Date(a.timestamp).toLocaleTimeString()) + "</div></div>" +
        '<span class="pill-badge ' + badgeCls + '" style="font-size:10px">' + esc(a.result) +
        (a.durationMs !== undefined ? " · " + a.durationMs + "ms" : "") + "</span>";
      item.appendChild(head);
      if (isOpen) {
        const lines = [];
        if (a.detail) lines.push("code: " + a.detail);
        if (a.argsSummary) lines.push("args: " + a.argsSummary);
        if (a.responseSummary) lines.push("resp: " + a.responseSummary);
        if (!lines.length) lines.push("(no extra trace payload)");
        const wrap = document.createElement("div");
        wrap.className = "audit-detail-wrap";
        if (justToggled !== "audit:" + key) wrap.style.animation = "none";
        const detail = document.createElement("div");
        detail.className = "audit-detail";
        detail.textContent = lines.join("\n");
        detail.onclick = (ev) => ev.stopPropagation();
        wrap.appendChild(detail);
        wrap.appendChild(iconButton("i-copy", "Copy details", (b) => copy(b, lines.join("\n"), "Details copied"), "mini"));
        item.appendChild(wrap);
      }
      list.appendChild(item);
    }
    if (justToggled && justToggled.startsWith("audit:")) justToggled = null;
  }

  function renderSkills() {
    const snap = state?.skills || { roots: [], skills: [], totalCount: 0, enabledCount: 0 };
    const rootsEl = $("skillRootsList");
    if (!snap.roots.length) {
      rootsEl.innerHTML = emptyRow("No workspace .agents/skills folder or custom skill folders yet.");
    } else {
      rootsEl.innerHTML = "";
      for (const r of snap.roots) {
        const row = document.createElement("div");
        row.className = "tool-row";
        const info = document.createElement("div");
        info.className = "tool-info";
        info.innerHTML =
          '<div class="row" style="gap:6px"><strong class="tool-name">' + esc(r.path) + "</strong>" +
          '<span class="pill-badge" style="font-size:10px">' + esc(r.kind) + "</span>" +
          (r.exists
            ? '<span class="pill-badge badge-ok" style="font-size:10px">' + r.skillCount + " skills</span>"
            : '<span class="pill-badge badge-err" style="font-size:10px">missing</span>') +
          "</div>";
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
    const filtered = snap.skills.filter((s) => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q));
    const list = $("skillsList");
    if (!filtered.length) {
      list.innerHTML = emptyRow(snap.skills.length ? "No skills match the filter." : "No skills found yet.");
      return;
    }
    list.innerHTML = "";
    for (const s of filtered) {
      const row = document.createElement("div");
      row.className = "tool-row";
      const info = document.createElement("div");
      info.className = "tool-info";
      info.innerHTML =
        '<div class="row" style="gap:6px"><strong class="tool-name">' + esc(s.name) + "</strong>" +
        '<span class="pill-badge" style="font-size:10px">' + esc(s.source) + "</span>" +
        (s.companionFilesCount > 0 ? '<span class="muted" style="font-size:10px">+' + s.companionFilesCount + " files</span>" : "") +
        "</div>" +
        '<div class="tool-desc">' + esc(s.description || "No description") + "</div>";
      row.appendChild(info);
      row.appendChild(makeSwitch(s.enabled, (on) => vscode.postMessage({ type: "setSkillEnabled", name: s.name, enabled: on }), "Enable " + s.name));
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
})();
