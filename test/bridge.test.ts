import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as vm from "node:vm";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AppServices } from "../src/core/appServices.js";
import { Logger } from "../src/logger.js";
import { startMcpHttpServer } from "../src/mcp/server.js";
import { renderControlCenterHtml } from "../src/extension/webviewHtml.js";

async function makeTempSandbox() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "ai-mcp-bridge-test-"));
  const workspace = path.join(base, "workspace");
  const dataDir = path.join(base, "data");
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });

  await fs.writeFile(
    path.join(workspace, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
      },
      include: ["src/**/*.ts"],
    }),
    "utf8"
  );
  await fs.mkdir(path.join(workspace, "src"), { recursive: true });
  await fs.writeFile(
    path.join(workspace, "src", "math.ts"),
    `export function addNumbers(a: number, b: number): number {\n  return a + b;\n}\n\nexport const answer = addNumbers(2, 3);\n`,
    "utf8"
  );
  await fs.writeFile(
    path.join(workspace, "src", "helper.py"),
    `class Calculator:\n    def multiply(self, x, y):\n        return x * y\n\ndef greet(name):\n    return f"hi {name}"\n`,
    "utf8"
  );
  // Large file (>400 lines) to verify default read_file windowing
  const longLines = Array.from({ length: 450 }, (_, i) => `line_${i + 1} = ${i + 1}`).join("\n");
  await fs.writeFile(path.join(workspace, "src", "big.txt"), longLines, "utf8");
  await fs.writeFile(path.join(workspace, ".env"), "API_KEY=super-secret-value\n", "utf8");
  // 1x1 transparent PNG for read_image test
  const png1x1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64"
  );
  await fs.writeFile(path.join(workspace, "src", "pixel.png"), png1x1);

  // Sample workspace skill (.agents/skills/sample-workflow)
  const sampleSkillDir = path.join(workspace, ".agents", "skills", "sample-workflow");
  await fs.mkdir(path.join(sampleSkillDir, "references"), { recursive: true });
  await fs.writeFile(
    path.join(sampleSkillDir, "SKILL.md"),
    `---\nname: sample-workflow\ndescription: Guided workflow for verifying edits and tests.\n---\n\n# Sample Workflow\n1. Inspect symbols first.\n2. Run tests after editing.\n`,
    "utf8"
  );
  await fs.writeFile(
    path.join(sampleSkillDir, "references", "checklist.md"),
    `# Verification Checklist\n- Check types\n- Run test suite\n`,
    "utf8"
  );

  // Custom external skill root
  const customSkillsRoot = path.join(base, "custom-skills");
  const customSkillDir = path.join(customSkillsRoot, "external-guide");
  await fs.mkdir(customSkillDir, { recursive: true });
  await fs.writeFile(
    path.join(customSkillDir, "SKILL.md"),
    `---\nname: external-guide\ndescription: >\n  External multi-line YAML description\n  for custom skills testing.\n---\n\n# External Guide\nAlways verify before completion.\n`,
    "utf8"
  );

  return {
    base,
    workspace,
    dataDir,
    customSkillsRoot,
    async cleanup() {
      await fs.rm(base, { recursive: true, force: true });
    },
  };
}

async function mcpRpc(
  baseUrl: string,
  method: string,
  params: unknown,
  options: { token?: string; sessionId?: string; id?: number }
): Promise<{ status: number; sessionId?: string; body: any }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (options.token) {
    headers["Authorization"] = `Bearer ${options.token}`;
  }
  if (options.sessionId) {
    headers["mcp-session-id"] = options.sessionId;
  }

  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: options.id ?? 1,
      method,
      params,
    }),
  });

  const text = await res.text();
  let parsed: any;
  if (text.trim().startsWith("event:") || text.includes("\ndata:")) {
    const dataLine = text
      .split(/\r?\n/)
      .find((l) => l.startsWith("data:"));
    parsed = dataLine ? JSON.parse(dataLine.slice("data:".length).trim()) : text;
  } else if (text.trim()) {
    parsed = JSON.parse(text);
  }

  return {
    status: res.status,
    sessionId: res.headers.get("mcp-session-id") ?? options.sessionId,
    body: parsed,
  };
}

test("Full agentic MCP suite: 48 tools, token safety, multi-edit, outline, cursors, tasks, resources", async () => {
  const sandbox = await makeTempSandbox();
  const log = new Logger("test-bridge", true);
  const services = AppServices.create({
    dataDir: sandbox.dataDir,
    permissionMode: "turbo",
  });
  await services.bindWorkspace([sandbox.workspace]);
  const token = await services.auth.ensureToken();
  const server = await startMcpHttpServer({
    services,
    log,
    preferredPort: 0,
    host: "127.0.0.1",
    auth: services.auth,
    requireAuth: true,
  });

  try {
    const baseUrl = `http://${server.host}:${server.port}`;

    // 1. Health & OAuth branding check (no legacy brand names)
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const oauthRes = await fetch(
      `${baseUrl}/oauth/authorize?client_id=test&redirect_uri=http://127.0.0.1/cb&response_type=code&state=s1`
    );
    const oauthHtml = await oauthRes.text();
    assert.ok(oauthHtml.includes("AI MCP Bridge"));
    assert.ok(!/localbridge|vs code/i.test(oauthHtml));

    // 2. Unauthenticated rejected
    const unauth = await mcpRpc(baseUrl, "initialize", {}, { id: 1 });
    assert.equal(unauth.status, 401);

    // 3. Initialize & check instructions
    const init = await mcpRpc(
      baseUrl,
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-harness", version: "1.0.0" },
      },
      { token, id: 1 }
    );
    assert.equal(init.status, 200);
    assert.ok(init.sessionId);
    assert.ok(init.body.result.instructions.includes("list_dir"));

    await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-session-id": init.sessionId!,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });

    // 4. List tools -> verify all 59 baseline tools (including semantic, skills, audio/video media)
    const listed = await mcpRpc(baseUrl, "tools/list", {}, { token, sessionId: init.sessionId, id: 2 });
    const toolNames: string[] = listed.body.result.tools.map((t: any) => t.name);
    assert.equal(toolNames.length, 59);
    assert.ok(toolNames.includes("read_image"));
    assert.ok(toolNames.includes("read_audio"));
    assert.ok(toolNames.includes("read_video"));
    for (const expected of [
      "list_dir",
      "read_files",
      "file_outline",
      "read_symbol",
      "edit_lines",
      "move_path",
      "wait_for_process",
      "git_stage",
      "git_commit",
      "manage_tasks",
      "add_project_decision",
      "find_symbol",
      "find_referencing_symbols",
      "replace_symbol_body",
      "insert_after_symbol",
      "insert_before_symbol",
      "rename_symbol",
      "load_skill",
      "get_skill",
    ]) {
      assert.ok(toolNames.includes(expected), `missing tool ${expected}`);
    }

    // 5. list_dir hides .env and summarizes directory
    const dirRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "list_dir", arguments: { path: ".", depth: 2 } },
      { token, sessionId: init.sessionId, id: 3 }
    );
    const dirText: string = dirRes.body.result.content[0].text;
    assert.ok(dirText.includes("src/"));
    assert.ok(dirText.includes("src/math.ts"));
    assert.ok(!dirText.includes(".env"));

    // 6. read_file default 400-line cap + read_files batch
    const bigRead = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "read_file", arguments: { path: "src/big.txt" } },
      { token, sessionId: init.sessionId, id: 4 }
    );
    const bigText: string = bigRead.body.result.content[0].text;
    assert.ok(bigText.includes("lines 1-400 of 450"));
    assert.ok(bigText.includes("offset=401"));

    const batchRead = await mcpRpc(
      baseUrl,
      "tools/call",
      {
        name: "read_files",
        arguments: {
          files: [
            { path: "src/math.ts", offset: 1, limit: 3 },
            { path: "src/helper.py", offset: 1, limit: 4 },
          ],
        },
      },
      { token, sessionId: init.sessionId, id: 5 }
    );
    const batchText: string = batchRead.body.result.content[0].text;
    assert.ok(batchText.includes("addNumbers"));
    assert.ok(batchText.includes("Calculator"));

    // 7. search_file filesOnly mode
    const searchRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "search_file", arguments: { query: "addNumbers", filesOnly: true } },
      { token, sessionId: init.sessionId, id: 6 }
    );
    assert.ok(searchRes.body.result.content[0].text.includes("src/math.ts (2 match(es)"));

    // 8. file_outline + read_symbol (TS & Python)
    const pyOutline = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "file_outline", arguments: { path: "src/helper.py" } },
      { token, sessionId: init.sessionId, id: 7 }
    );
    const pyOutlineJson = JSON.parse(pyOutline.body.result.content[0].text);
    assert.equal(pyOutlineJson.language, "python");
    assert.ok(pyOutlineJson.symbols.some((s: any) => s.name === "Calculator"));

    const readSym = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "read_symbol", arguments: { path: "src/helper.py", symbol: "greet" } },
      { token, sessionId: init.sessionId, id: 8 }
    );
    assert.ok(readSym.body.result.content[0].text.includes("def greet(name):"));

    // 9. Multi-edit + expected_hash guard + edit_lines + undo_edit + move_path
    const readMath = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "read_file", arguments: { path: "src/math.ts" } },
      { token, sessionId: init.sessionId, id: 9 }
    );
    const hashMatch = readMath.body.result.content[0].text.match(/sha256:([a-f0-9]+)/);
    assert.ok(hashMatch);

    const multiEdit = await mcpRpc(
      baseUrl,
      "tools/call",
      {
        name: "edit_file",
        arguments: {
          path: "src/math.ts",
          expected_hash: hashMatch![1],
          edits: [
            { old_string: "return a + b;", new_string: "return a + b + 1;" },
            { old_string: "addNumbers(2, 3)", new_string: "addNumbers(10, 20)" },
          ],
        },
      },
      { token, sessionId: init.sessionId, id: 10 }
    );
    assert.ok(!multiEdit.body.result.isError);
    const afterMulti = await fs.readFile(path.join(sandbox.workspace, "src", "math.ts"), "utf8");
    assert.ok(afterMulti.includes("return a + b + 1;"));
    assert.ok(afterMulti.includes("addNumbers(10, 20)"));

    // Stale expected_hash must fail with FILE_CONFLICT
    const staleEdit = await mcpRpc(
      baseUrl,
      "tools/call",
      {
        name: "edit_file",
        arguments: {
          path: "src/math.ts",
          expected_hash: hashMatch![1],
          old_string: "return a + b + 1;",
          new_string: "return 0;",
        },
      },
      { token, sessionId: init.sessionId, id: 11 }
    );
    assert.equal(staleEdit.body.result.isError, true);
    assert.ok(staleEdit.body.result.content[0].text.includes("FILE_CONFLICT"));

    // edit_lines + undo_edit
    const lineEdit = await mcpRpc(
      baseUrl,
      "tools/call",
      {
        name: "edit_lines",
        arguments: {
          path: "src/math.ts",
          start_line: 1,
          end_line: 0,
          new_content: "// header comment",
        },
      },
      { token, sessionId: init.sessionId, id: 12 }
    );
    assert.ok(!lineEdit.body.result.isError);
    const afterLineEdit = await fs.readFile(path.join(sandbox.workspace, "src", "math.ts"), "utf8");
    assert.ok(afterLineEdit.startsWith("// header comment"));

    const undoRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "undo_edit", arguments: { path: "src/math.ts" } },
      { token, sessionId: init.sessionId, id: 13 }
    );
    assert.ok(!undoRes.body.result.isError);

    // move_path
    const moveRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "move_path", arguments: { from: "src/big.txt", to: "src/archive/big.txt" } },
      { token, sessionId: init.sessionId, id: 14 }
    );
    assert.ok(!moveRes.body.result.isError);
    const movedExists = await fs
      .stat(path.join(sandbox.workspace, "src", "archive", "big.txt"))
      .then(() => true)
      .catch(() => false);
    assert.equal(movedExists, true);

    // 10. Process incremental cursor + wait_for_process
    const startProc = await mcpRpc(
      baseUrl,
      "tools/call",
      {
        name: "start_process",
        arguments: {
          command: `node -e "console.log('step1'); setTimeout(() => console.log('step2'), 150);"`,
        },
      },
      { token, sessionId: init.sessionId, id: 15 }
    );
    const procId = JSON.parse(startProc.body.result.content[0].text).processId;
    const waited = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "wait_for_process", arguments: { processId: procId, waitMs: 3000 } },
      { token, sessionId: init.sessionId, id: 16 }
    );
    const waitJson = JSON.parse(waited.body.result.content[0].text);
    assert.ok(waitJson.stdout.includes("step1") && waitJson.stdout.includes("step2"));
    assert.ok(waitJson.stdoutCursor > 0);
    await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "stop_process", arguments: { processId: procId, force: true } },
      { token, sessionId: init.sessionId, id: 17 }
    );

    // 10b. run_command with quotes & && + background_after_ms
    const runRes = await mcpRpc(
      baseUrl,
      "tools/call",
      {
        name: "run_command",
        arguments: { command: `node -e "console.log('cmd_ok')" && echo chain_ok` },
      },
      { token, sessionId: init.sessionId, id: 170 }
    );
    const runJson = JSON.parse(runRes.body.result.content[0].text);
    assert.equal(runJson.success, true);
    assert.ok(runJson.stdout.includes("cmd_ok"));
    assert.ok(runJson.stdout.includes("chain_ok"));

    // 11. manage_tasks + add_project_decision + MCP resources
    const addTask = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "manage_tasks", arguments: { action: "add", title: "Ship bridge", status: "in_progress" } },
      { token, sessionId: init.sessionId, id: 18 }
    );
    const tasksJson = JSON.parse(addTask.body.result.content[0].text);
    assert.equal(tasksJson.tasks.length, 1);
    assert.equal(tasksJson.tasks[0].title, "Ship bridge");

    const resList = await mcpRpc(
      baseUrl,
      "resources/list",
      {},
      { token, sessionId: init.sessionId, id: 19 }
    );
    assert.equal(resList.body.result.resources.length, 2);

    const resRead = await mcpRpc(
      baseUrl,
      "resources/read",
      { uri: "bridge://workspace/overview" },
      { token, sessionId: init.sessionId, id: 20 }
    );
    assert.ok(resRead.body.result.contents[0].text.includes("Ship bridge"));

    // 12. LSP & diagnostics still work cleanly
    const diagTarget = path.join(sandbox.workspace, "src", "broken.ts");
    await fs.writeFile(diagTarget, `const x: number = "oops";\nexport { x };\n`, "utf8");
    const diagRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "get_diagnostics", arguments: { file: "src/broken.ts" } },
      { token, sessionId: init.sessionId, id: 21 }
    );
    const diagJson = JSON.parse(diagRes.body.result.content[0].text);
    assert.ok(diagJson.count >= 1);

    // 13. read_image returns MCP image content block
    const imgRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "read_image", arguments: { path: "src/pixel.png" } },
      { token, sessionId: init.sessionId, id: 22 }
    );
    assert.equal(imgRes.body.result.content[0].type, "image");
    assert.equal(imgRes.body.result.content[0].mimeType, "image/png");
    assert.ok(imgRes.body.result.content[0].data.length > 10);

    // 14. git_status on non-git workspace returns clean info instead of throwing
    const gitRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "git_status", arguments: {} },
      { token, sessionId: init.sessionId, id: 23 }
    );
    assert.ok(!gitRes.body.result.isError);
    assert.ok(gitRes.body.result.content[0].text.includes("Not a git repository"));

    // 15. PowerShell shell execution works cleanly
    const psRes = await mcpRpc(
      baseUrl,
      "tools/call",
      {
        name: "run_command",
        arguments: { command: "Write-Output (2 + 3)", shell: "powershell.exe" },
      },
      { token, sessionId: init.sessionId, id: 24 }
    );
    const psJson = JSON.parse(psRes.body.result.content[0].text);
    assert.equal(psJson.success, true);
    assert.equal(psJson.stdout.trim(), "5");

    // 16. Verify rich audit.jsonl + mcp-debug.log trace recording (including argsSummary & TOOL_ERROR)
    const auditRecs = await services.audit.readRecent(20);
    assert.ok(auditRecs.some((r) => r.operation === "run_command" && r.argsSummary?.includes("Write-Output")));
    assert.ok(auditRecs.some((r) => r.operation === "edit_file" && r.result === "ERROR"));
    const debugLogText = await fs.readFile(services.audit.getDebugLogPath(), "utf8");
    assert.ok(debugLogText.includes("args:") && debugLogText.includes("resp:"));
  } finally {
    await server.stop();
    await services.disposeExecution();
    await sandbox.cleanup();
  }
});

test("Read-only permission mode blocks mutating tools cleanly with isError=true", async () => {
  const sandbox = await makeTempSandbox();
  const log = new Logger("test-readonly", true);
  const services = AppServices.create({
    dataDir: sandbox.dataDir,
    permissionMode: "read-only",
  });
  await services.bindWorkspace([sandbox.workspace]);
  const server = await startMcpHttpServer({
    services,
    log,
    preferredPort: 0,
    host: "127.0.0.1",
    auth: services.auth,
    requireAuth: false,
  });

  try {
    const baseUrl = `http://${server.host}:${server.port}`;
    const init = await mcpRpc(
      baseUrl,
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "readonly-client", version: "1.0.0" },
      },
      { id: 1 }
    );
    await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": init.sessionId!,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });

    for (const call of [
      { name: "edit_file", arguments: { path: "src/math.ts", old_string: "a + b", new_string: "a - b" } },
      { name: "replace_symbol_body", arguments: { relative_path: "src/math.ts", name_path: "addNumbers", body: "export function addNumbers() { return 0; }" } },
      { name: "rename_symbol", arguments: { relative_path: "src/math.ts", name_path: "addNumbers", new_name: "sumNumbers" } },
      { name: "move_path", arguments: { from: "src/math.ts", to: "src/math2.ts" } },
      { name: "git_commit", arguments: { message: "nope" } },
      { name: "manage_tasks", arguments: { action: "add", title: "nope" } },
    ]) {
      const res = await mcpRpc(baseUrl, "tools/call", call, { sessionId: init.sessionId, id: 2 });
      assert.equal(res.body.result?.isError, true, `${call.name} should be blocked`);
    }

    const readSkillRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "load_skill", arguments: {} },
      { sessionId: init.sessionId, id: 3 }
    );
    assert.ok(!readSkillRes.body.result?.isError, "load_skill should succeed in read-only mode");
  } finally {
    await server.stop();
    await services.disposeExecution();
    await sandbox.cleanup();
  }
});

test("Dynamic McpHub + tool_discovery + live per-tool toggles + self-loop guard", async () => {
  const sandbox = await makeTempSandbox();
  const log = new Logger("test-hub", true);
  const services = AppServices.create({
    dataDir: sandbox.dataDir,
    permissionMode: "turbo",
    log,
  });
  await services.bindWorkspace([sandbox.workspace]);
  const server = await startMcpHttpServer({
    services,
    log,
    preferredPort: 0,
    host: "127.0.0.1",
    auth: services.auth,
    requireAuth: false,
  });

  try {
    const baseUrl = `http://${server.host}:${server.port}`;
    const init = await mcpRpc(
      baseUrl,
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "hub-client", version: "1.0.0" },
      },
      { id: 1 }
    );
    await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": init.sessionId!,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });

    const initialList = await mcpRpc(baseUrl, "tools/list", {}, { sessionId: init.sessionId, id: 2 });
    assert.equal(initialList.body.result.tools.length, 59);

    services.toolPermissions.setLevel("delete_file", "blocked");
    const afterBlock = await mcpRpc(baseUrl, "tools/list", {}, { sessionId: init.sessionId, id: 3 });
    assert.equal(afterBlock.body.result.tools.length, 58);
    assert.ok(!afterBlock.body.result.tools.some((t: any) => t.name === "delete_file"));

    const dummyPath = path.resolve("D:/Original Extension/ai_mcp_bridge/test/fixtures/dummyMcp.mjs");
    const snap = await services.hub.saveConfigJson(
      JSON.stringify({
        mcpServers: {
          "ai-mcp-bridge": { url: `${baseUrl}/mcp` },
          "dummy-downstream": {
            command: process.execPath,
            args: [dummyPath],
            disabled: false,
          },
        },
      })
    );
    assert.equal(snap.servers.length, 1);
    assert.equal(snap.servers[0]!.name, "dummy-downstream");
    assert.equal(snap.servers[0]!.status, "connected");
    assert.equal(snap.servers[0]!.tools.length, 2);

    const withHub = await mcpRpc(baseUrl, "tools/list", {}, { sessionId: init.sessionId, id: 4 });
    assert.equal(withHub.body.result.tools.length, 61);

    const discRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "discover_local_mcps", arguments: {} },
      { sessionId: init.sessionId, id: 5 }
    );
    const discJson = JSON.parse(discRes.body.result.content[0].text);
    assert.equal(discJson.servers[0].name, "dummy-downstream");
    assert.equal(discJson.servers[0].enabledTools, 2);

    const listDown = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "list_local_mcp_tools", arguments: { server: "dummy-downstream", toolName: "ping_echo" } },
      { sessionId: init.sessionId, id: 6 }
    );
    const listDownJson = JSON.parse(listDown.body.result.content[0].text);
    assert.equal(listDownJson.tools[0].name, "ping_echo");
    assert.ok(listDownJson.tools[0].inputSchema);

    // 2b. list_local_mcp_tools namesOnly mode
    const namesOnlyRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "list_local_mcp_tools", arguments: { server: "dummy-downstream", namesOnly: true } },
      { sessionId: init.sessionId, id: 60 }
    );
    const namesOnlyJson = JSON.parse(namesOnlyRes.body.result.content[0].text);
    assert.equal(namesOnlyJson.tools.length, 2);
    assert.equal(namesOnlyJson.tools[0].description, undefined);

    const callDown = await mcpRpc(
      baseUrl,
      "tools/call",
      {
        name: "call_local_mcp_tool",
        arguments: { server: "dummy-downstream", tool: "ping_echo", arguments: { text: "hello" } },
      },
      { sessionId: init.sessionId, id: 7 }
    );
    assert.equal(callDown.body.result.content[0].text, "downstream:hello");

    await services.hub.setToolEnabled("dummy-downstream", "secret_action", false);
    const blockedDown = await mcpRpc(
      baseUrl,
      "tools/call",
      {
        name: "call_local_mcp_tool",
        arguments: { server: "dummy-downstream", tool: "secret_action", arguments: {} },
      },
      { sessionId: init.sessionId, id: 8 }
    );
    assert.equal(blockedDown.body.result.isError, true);
  } finally {
    await server.stop();
    await services.disposeExecution();
    await sandbox.cleanup();
  }
});

test("Stdio transport responds cleanly on stdout without log pollution", async () => {
  const sandbox = await makeTempSandbox();
  try {
    const child = spawn(
      process.execPath,
      [
        "dist/index.js",
        "--stdio",
        "--workspace",
        sandbox.workspace,
        "--data-dir",
        sandbox.dataDir,
      ],
      {
        cwd: "D:/Original Extension/ai_mcp_bridge",
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    const stdoutChunks: string[] = [];
    child.stdout.on("data", (d) => stdoutChunks.push(String(d)));

    const initReq =
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "stdio-smoke", version: "1.0.0" },
        },
      }) + "\n";

    child.stdin.write(initReq);

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Stdio initialize timed out")), 5000);
      const check = () => {
        const full = stdoutChunks.join("");
        if (full.includes('"id":1') && full.includes("ai-mcp-bridge")) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout.on("data", check);
    });

    const stdoutText = stdoutChunks.join("").trim();
    const parsed = JSON.parse(stdoutText.split(/\r?\n/)[0]!);
    assert.equal(parsed.result.serverInfo.name, "ai-mcp-bridge");

    child.kill("SIGTERM");
  } finally {
    await sandbox.cleanup();
  }
});

test("Serena semantic tools & Skills progressive disclosure", async () => {
  const sandbox = await makeTempSandbox();
  await fs.writeFile(
    path.join(sandbox.workspace, "src", "consumer.ts"),
    `import { addNumbers } from "./math.js";\nexport const doubled = addNumbers(4, 5) * 2;\n`,
    "utf8"
  );

  const log = new Logger("test-semantic-skills", true);
  const services = AppServices.create({
    dataDir: sandbox.dataDir,
    permissionMode: "turbo",
    log,
  });
  await services.bindWorkspace([sandbox.workspace]);
  await services.skills.init();
  await services.skills.addRoot(sandbox.customSkillsRoot);

  const server = await startMcpHttpServer({
    services,
    log,
    preferredPort: 0,
    host: "127.0.0.1",
    auth: services.auth,
    requireAuth: false,
  });

  try {
    const baseUrl = `http://${server.host}:${server.port}`;
    const init = await mcpRpc(
      baseUrl,
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "semantic-client", version: "1.0.0" },
      },
      { id: 1 }
    );
    await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": init.sessionId!,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });

    // 1. find_symbol locates TS & Python symbols with name paths and body
    const pyFind = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "find_symbol", arguments: { name_path_pattern: "Calculator/multiply", relative_path: "src", include_body: true } },
      { sessionId: init.sessionId, id: 2 }
    );
    const pyFindJson = JSON.parse(pyFind.body.result.content[0].text);
    assert.ok(pyFindJson.matches.length >= 1);
    assert.ok(pyFindJson.matches[0].body.includes("return x * y"));

    // 2. find_referencing_symbols locates call sites of addNumbers
    const refsRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "find_referencing_symbols", arguments: { name_path: "addNumbers", relative_path: "src/math.ts" } },
      { sessionId: init.sessionId, id: 3 }
    );
    const refsJson = JSON.parse(refsRes.body.result.content[0].text);
    assert.ok(refsJson.count >= 2);
    assert.ok(refsJson.references.some((r: any) => r.file.endsWith("consumer.ts")));

    // 3. replace_symbol_body, insert_before_symbol, insert_after_symbol
    const replRes = await mcpRpc(
      baseUrl,
      "tools/call",
      {
        name: "replace_symbol_body",
        arguments: {
          relative_path: "src/helper.py",
          name_path: "greet",
          body: "def greet(name):\n    return f\"hello {name}\"",
        },
      },
      { sessionId: init.sessionId, id: 4 }
    );
    assert.ok(!replRes.body.result.isError);

    const beforeRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "insert_before_symbol", arguments: { relative_path: "src/helper.py", name_path: "greet", body: "# Greeting helper" } },
      { sessionId: init.sessionId, id: 5 }
    );
    assert.ok(!beforeRes.body.result.isError);

    const afterRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "insert_after_symbol", arguments: { relative_path: "src/helper.py", name_path: "greet", body: "def farewell(name):\n    return f\"bye {name}\"" } },
      { sessionId: init.sessionId, id: 6 }
    );
    assert.ok(!afterRes.body.result.isError);
    const updatedPy = await fs.readFile(path.join(sandbox.workspace, "src", "helper.py"), "utf8");
    assert.ok(updatedPy.includes('# Greeting helper\ndef greet(name):\n    return f"hello {name}"'));
    assert.ok(updatedPy.includes("def farewell(name):"));

    // 4. rename_symbol atomically renames addNumbers -> sumNumbers across math.ts and consumer.ts
    const renameRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "rename_symbol", arguments: { relative_path: "src/math.ts", name_path: "addNumbers", new_name: "sumNumbers" } },
      { sessionId: init.sessionId, id: 7 }
    );
    const renameJson = JSON.parse(renameRes.body.result.content[0].text);
    assert.ok(renameJson.filesModified.length >= 2);
    const mathAfter = await fs.readFile(path.join(sandbox.workspace, "src", "math.ts"), "utf8");
    const consumerAfter = await fs.readFile(path.join(sandbox.workspace, "src", "consumer.ts"), "utf8");
    assert.ok(mathAfter.includes("export function sumNumbers("));
    assert.ok(consumerAfter.includes("sumNumbers(4, 5)"));

    // 5. load_skill lists workspace + custom skills
    const loadRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "load_skill", arguments: {} },
      { sessionId: init.sessionId, id: 8 }
    );
    const loadJson = JSON.parse(loadRes.body.result.content[0].text);
    assert.equal(loadJson.enabledCount, 2);
    assert.ok(loadJson.skills.some((s: any) => s.name === "sample-workflow" && s.companionFilesCount === 1));
    assert.ok(loadJson.skills.some((s: any) => s.name === "external-guide" && s.description.includes("multi-line YAML")));

    // 6. get_skill reads SKILL.md and companion file
    const getMd = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "get_skill", arguments: { name: "sample-workflow" } },
      { sessionId: init.sessionId, id: 9 }
    );
    assert.ok(getMd.body.result.content[0].text.includes("Inspect symbols first."));
    assert.ok(getMd.body.result.content[0].text.includes("references/checklist.md"));

    const getComp = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "get_skill", arguments: { name: "sample-workflow", file: "references/checklist.md" } },
      { sessionId: init.sessionId, id: 10 }
    );
    assert.ok(getComp.body.result.content[0].text.includes("Verification Checklist"));

    // 7. Traversal attempt outside skill dir fails cleanly
    const escapeRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "get_skill", arguments: { name: "sample-workflow", file: "../../../.env" } },
      { sessionId: init.sessionId, id: 11 }
    );
    assert.equal(escapeRes.body.result.isError, true);

    // 8. Disabling a skill hides it from load_skill and get_skill
    await services.skills.setSkillEnabled("sample-workflow", false);
    const loadAfterDisable = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "load_skill", arguments: {} },
      { sessionId: init.sessionId, id: 12 }
    );
    const loadAfterJson = JSON.parse(loadAfterDisable.body.result.content[0].text);
    assert.equal(loadAfterJson.enabledCount, 1);
    assert.ok(!loadAfterJson.skills.some((s: any) => s.name === "sample-workflow"));

    const getDisabled = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "get_skill", arguments: { name: "sample-workflow" } },
      { sessionId: init.sessionId, id: 13 }
    );
    assert.equal(getDisabled.body.result.isError, true);

    // 9. Validate rendered Control Center webview HTML has valid, crash-free JavaScript
    const mediaDir = path.resolve("extension", "media");
    const html = renderControlCenterHtml({
      mediaDir,
      nonce: "nonce-test",
      cspSource: "vscode-resource:",
      styleUri: "style.css",
      scriptUri: "script.js",
    });
    assert.ok(html.includes('<script nonce="nonce-test" src="script.js"></script>'));
    assert.ok(html.includes('<link rel="stylesheet" href="style.css" />'));
    assert.ok(html.includes('id="modePills"') && html.includes('data-mode="ask"'));
    assert.ok(!/<script nonce="nonce-test">/.test(html), "no inline script");
    const script = await fs.readFile(path.join(mediaDir, "controlCenter.js"), "utf8");
    assert.doesNotThrow(() => new vm.Script(script));
    // Every element id the script looks up must exist in the markup.
    const markup = await fs.readFile(path.join(mediaDir, "controlCenter.html"), "utf8");
    const ids = new Set([...markup.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
    const missing = [...new Set([...script.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]))].filter((id) => !ids.has(id));
    assert.deepEqual(missing, [], `script references missing ids: ${missing.join(", ")}`);
  } finally {
    await server.stop();
    await services.disposeExecution();
    await sandbox.cleanup();
  }
});

test("Audit fixes: cross-session undo_edit, cmd.exe start_process, clean Python env, nested git", async () => {
  const sandbox = await makeTempSandbox();
  await fs.writeFile(
    path.join(sandbox.workspace, "src", "consumer.ts"),
    `import { addNumbers } from "./math.js";\nexport const doubled = addNumbers(4, 5) * 2;\n`,
    "utf8"
  );

  // Create a nested git repo inside a non-git workspace root
  const nestedRepo = path.join(sandbox.workspace, "nested_pkg");
  await fs.mkdir(nestedRepo, { recursive: true });
  await fs.writeFile(path.join(nestedRepo, "hello.txt"), "hello\n", "utf8");
  await new Promise<void>((resolve, reject) => {
    const p = spawn("git", ["init"], { cwd: nestedRepo, windowsHide: true });
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`git init failed: ${code}`))));
    p.on("error", reject);
  });

  const log = new Logger("test-audit-fixes", true);
  const services = AppServices.create({
    dataDir: sandbox.dataDir,
    permissionMode: "turbo",
    log,
  });
  await services.bindWorkspace([sandbox.workspace]);

  const server = await startMcpHttpServer({
    services,
    log,
    preferredPort: 0,
    host: "127.0.0.1",
    auth: services.auth,
    requireAuth: false,
  });

  try {
    const baseUrl = `http://${server.host}:${server.port}`;

    // Session 1 performs rename_symbol
    const s1 = await mcpRpc(
      baseUrl,
      "initialize",
      { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "s1", version: "1.0.0" } },
      { id: 1 }
    );
    await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "mcp-session-id": s1.sessionId! },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    const renameRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "rename_symbol", arguments: { relative_path: "src/math.ts", name_path: "addNumbers", new_name: "sumNumbers" } },
      { sessionId: s1.sessionId, id: 2 }
    );
    assert.ok(!renameRes.body.result.isError);

    // Session 2 (new HTTP session) undoes src/math.ts cleanly!
    const s2 = await mcpRpc(
      baseUrl,
      "initialize",
      { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "s2", version: "1.0.0" } },
      { id: 3 }
    );
    await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "mcp-session-id": s2.sessionId! },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    const undoRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "undo_edit", arguments: { path: "src/math.ts" } },
      { sessionId: s2.sessionId, id: 4 }
    );
    assert.ok(undoRes.body.result.content[0].text.includes("Reverted src/math.ts (from rename_symbol)"));
    const restoredMath = await fs.readFile(path.join(sandbox.workspace, "src", "math.ts"), "utf8");
    assert.ok(restoredMath.includes("export function addNumbers("));

    // start_process with explicit shell="cmd.exe" runs command non-interactively
    if (process.platform === "win32") {
      const startRes = await mcpRpc(
        baseUrl,
        "tools/call",
        { name: "start_process", arguments: { command: "echo CMD_DIRECT_OK", shell: "cmd.exe" } },
        { sessionId: s2.sessionId, id: 5 }
      );
      const started = JSON.parse(startRes.body.result.content[0].text);
      const waitRes = await mcpRpc(
        baseUrl,
        "tools/call",
        { name: "wait_for_process", arguments: { processId: started.processId, waitMs: 5000 } },
        { sessionId: s2.sessionId, id: 6 }
      );
      const out = JSON.parse(waitRes.body.result.content[0].text);
      assert.ok(out.stdout.includes("CMD_DIRECT_OK"));
      assert.equal(out.status, "exited");
      assert.equal(out.exitCode, 0);

      // Clean Python execution without PyManager unmanaged-install warnings or ./Python download
      const envRes = await mcpRpc(baseUrl, "tools/call", { name: "get_environment", arguments: {} }, { sessionId: s2.sessionId, id: 7 });
      const envJson = JSON.parse(envRes.body.result.content[0].text);
      if (envJson.pythonVersion) {
        assert.ok(!envJson.pythonVersion.includes("Failed to read unmanaged installs"));
        const pyRun = await mcpRpc(
          baseUrl,
          "tools/call",
          { name: "run_command", arguments: { command: "python -c \"print(5 + 7)\"", timeout_ms: 8000 } },
          { sessionId: s2.sessionId, id: 8 }
        );
        const pyJson = JSON.parse(pyRun.body.result.content[0].text);
        assert.equal(pyJson.success, true);
        assert.equal(pyJson.exitCode, 0);
        assert.equal(pyJson.stdout.trim(), "12");
      }
    }

    // Repository-aware Git reports nested repo at root and works when path="nested_pkg" is passed
    const rootGit = await mcpRpc(baseUrl, "tools/call", { name: "git_status", arguments: {} }, { sessionId: s2.sessionId, id: 9 });
    assert.ok(rootGit.body.result.content[0].text.includes("nested_pkg"));

    const nestedGit = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "git_status", arguments: { path: "nested_pkg" } },
      { sessionId: s2.sessionId, id: 10 }
    );
    assert.ok(nestedGit.body.result.content[0].text.includes("hello.txt"));

    const wsInfo = await mcpRpc(baseUrl, "tools/call", { name: "get_workspace_info", arguments: {} }, { sessionId: s2.sessionId, id: 11 });
    const wsJson = JSON.parse(wsInfo.body.result.content[0].text);
    assert.equal(wsJson.gitIsRepo, false);
    assert.ok(wsJson.nestedGitRepos.includes("nested_pkg"));

    // Multimodal read_audio (minimal PCM WAV) & error rejection
    const wavBuf = Buffer.alloc(44 + 800, 0);
    wavBuf.write("RIFF", 0);
    wavBuf.writeUInt32LE(36 + 800, 4);
    wavBuf.write("WAVE", 8);
    wavBuf.write("fmt ", 12);
    wavBuf.writeUInt32LE(16, 16);
    wavBuf.writeUInt16LE(1, 20);
    wavBuf.writeUInt16LE(1, 22);
    wavBuf.writeUInt32LE(8000, 24);
    wavBuf.writeUInt32LE(16000, 28);
    wavBuf.writeUInt16LE(2, 32);
    wavBuf.writeUInt16LE(16, 34);
    wavBuf.write("data", 36);
    wavBuf.writeUInt32LE(800, 40);
    await fs.writeFile(path.join(sandbox.workspace, "src", "tone.wav"), wavBuf);

    const audioRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "read_audio", arguments: { path: "src/tone.wav" } },
      { sessionId: s2.sessionId, id: 12 }
    );
    assert.equal(audioRes.body.result.content[0].type, "audio");
    assert.equal(audioRes.body.result.content[0].mimeType, "audio/wav");

    const badVideoRes = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "read_video", arguments: { path: "src/math.ts" } },
      { sessionId: s2.sessionId, id: 13 }
    );
    assert.equal(badVideoRes.body.result.isError, true);

    // If ffmpeg is present on PATH, verify read_video keyframes + includeAudio + metadata + blob
    const hasFfmpeg = await new Promise<boolean>((resolve) => {
      const p = spawn(
        "ffmpeg",
        ["-y", "-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=5", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:v", "libx264", "-c:a", "aac", "-movflags", "+faststart", "-shortest", "src/sample.mp4"],
        { cwd: sandbox.workspace, windowsHide: true }
      );
      p.on("error", () => resolve(false));
      p.on("close", (code) => resolve(code === 0));
    });
    if (hasFfmpeg) {
      const kfRes = await mcpRpc(
        baseUrl,
        "tools/call",
        { name: "read_video", arguments: { path: "src/sample.mp4", mode: "keyframes", maxFrames: 2, includeAudio: true } },
        { sessionId: s2.sessionId, id: 14 }
      );
      const blocks = kfRes.body.result.content as Array<any>;
      const imgCount = blocks.filter((b) => b.type === "image").length;
      const audCount = blocks.filter((b) => b.type === "audio").length;
      assert.equal(imgCount, 2);
      assert.equal(audCount, 1);

      const blobRes = await mcpRpc(
        baseUrl,
        "tools/call",
        { name: "read_video", arguments: { path: "src/sample.mp4", mode: "blob" } },
        { sessionId: s2.sessionId, id: 15 }
      );
      assert.equal(blobRes.body.result.content[0].type, "resource");
      assert.equal(blobRes.body.result.content[0].resource.mimeType, "video/mp4");

      // Videos larger than 5MB text limit must work cleanly in metadata and keyframes modes
      const rawMp4 = await fs.readFile(path.join(sandbox.workspace, "src", "sample.mp4"));
      await fs.writeFile(
        path.join(sandbox.workspace, "src", "large.mp4"),
        Buffer.concat([rawMp4, Buffer.alloc(5.5 * 1024 * 1024, 0)])
      );
      const largeMeta = await mcpRpc(
        baseUrl,
        "tools/call",
        { name: "read_video", arguments: { path: "src/large.mp4", mode: "metadata" } },
        { sessionId: s2.sessionId, id: 16 }
      );
      assert.ok(!largeMeta.body.result.isError);
      const largeMetaJson = JSON.parse(largeMeta.body.result.content[0].text);
      assert.ok(largeMetaJson.sizeBytes > 5_242_880);

      const largeKf = await mcpRpc(
        baseUrl,
        "tools/call",
        { name: "read_video", arguments: { path: "src/large.mp4", mode: "keyframes", maxFrames: 2 } },
        { sessionId: s2.sessionId, id: 17 }
      );
      assert.ok(!largeKf.body.result.isError);
      assert.equal((largeKf.body.result.content as Array<any>).filter((b) => b.type === "image").length, 2);
    }

    // Multi-file atomic undo via includeGroup=true
    await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "undo_edit", arguments: { path: "src/consumer.ts" } },
      { sessionId: s2.sessionId, id: 18 }
    );
    await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "rename_symbol", arguments: { relative_path: "src/math.ts", name_path: "addNumbers", new_name: "batchSum" } },
      { sessionId: s2.sessionId, id: 19 }
    );
    const groupUndo = await mcpRpc(
      baseUrl,
      "tools/call",
      { name: "undo_edit", arguments: { path: "src/math.ts", includeGroup: true } },
      { sessionId: s2.sessionId, id: 20 }
    );
    assert.ok(groupUndo.body.result.content[0].text.includes("src/math.ts"));
    assert.ok(groupUndo.body.result.content[0].text.includes("src/consumer.ts"));
    assert.ok((await fs.readFile(path.join(sandbox.workspace, "src", "consumer.ts"), "utf8")).includes("addNumbers(4, 5)"));
  } finally {
    await server.stop();
    await services.disposeExecution();
    await sandbox.cleanup();
  }
});
