// AI MCP Bridge Control Center webview script (runs inside the VS Code webview sandbox).
"use strict";
(() => {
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
    return state.publicBaseUrl.replace(/\/+$/, "") + "/mcp";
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
        /^http:\/\//i.test(state.publicBaseUrl) &&
        !/^http:\/\/(127\.0\.0\.1|localhost)\b/i.test(state.publicBaseUrl);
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
            (srv.recentLogs.length ? '<pre style="white-space:pre-wrap;margin:6px 0 0;font-size:10px">' + esc(srv.recentLogs.slice(-8).join("\n")) + '</pre>' : '') + '</div>';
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
        detail.textContent = lines.join("\n");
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
})();
