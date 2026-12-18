import test from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isAllowedHost } from "../src/mcp/server.js";
import { clientKey } from "../src/auth/rateLimiter.js";
import { EditHistoryStore } from "../src/workspace/editing.js";

test("DNS-rebinding guard accepts loopback and trusted hosts only", () => {
  for (const ok of ["127.0.0.1:37190", "localhost:37190", "[::1]:37190", "app.localhost", "LOCALHOST"]) {
    assert.equal(isAllowedHost(ok, []), true, ok);
  }
  assert.equal(isAllowedHost("attacker.example:37190", []), false);
  assert.equal(isAllowedHost("127.0.0.1.attacker.example", []), false);
  assert.equal(isAllowedHost(undefined, []), false);
  assert.equal(isAllowedHost("mcp.example.com", ["mcp.example.com"]), true);
});

test("server with auth off refuses foreign Host headers", async () => {
  const { AppServices } = await import("../src/core/appServices.js");
  const { Logger } = await import("../src/logger.js");
  const { startMcpHttpServer } = await import("../src/mcp/server.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aimcp-sec-"));
  const ws = path.join(root, "ws");
  await fs.mkdir(ws);
  const log = new Logger("test", true);
  const services = AppServices.create({ dataDir: path.join(root, "data"), log, permissionMode: "turbo" });
  await services.bindWorkspace([ws]);
  const handle = await startMcpHttpServer({ services, log, preferredPort: 0, auth: services.auth, requireAuth: false });
  try {
    const get = (hostHeader: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: handle.port, path: "/mcp", method: "GET", headers: { Host: hostHeader } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
    assert.equal(await get("attacker.example"), 403);
    assert.notEqual(await get(`127.0.0.1:${handle.port}`), 403);
  } finally {
    await handle.stop();
    await services.disposeExecution();
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("undo history drops oldest operations past its memory budget", () => {
  const store = new EditHistoryStore(50, 1024 * 1024); // 1 MB budget
  const big = "x".repeat(300 * 1024); // ~600 KB as UTF-16
  for (let i = 0; i < 4; i++) {
    store.record({ path: `/w/f${i}.txt`, previousContent: big, existed: true, tool: "write_file", timestamp: Date.now(), groupId: `g${i}` });
  }
  const ops = store.listOperations(50).map((o) => o.id);
  assert.deepEqual(ops, ["g3"], "only the newest operation fits; it is always kept");
});

test("run_command with powershell.exe uses PowerShell 7 when installed (&& and Select-Object exit code)", async (t) => {
  const { findPwsh } = await import("../src/execution/commandRunner.js");
  if (process.platform !== "win32" || !findPwsh()) {
    t.skip("PowerShell 7 not installed");
    return;
  }
  const { startBridge } = await import("./helpers.js");
  const bridge = await startBridge("turbo");
  try {
    const r = JSON.parse(
      await bridge.text("run_command", {
        command: "node --version && node --help | Select-Object -First 1",
        shell: "powershell.exe",
        timeout_ms: 30000,
      })
    );
    assert.equal(r.exitCode, 0, JSON.stringify(r));
    assert.match(r.stdout, /^v\d+/);
  } finally {
    await bridge.close();
  }
});

test("clientKey ignores spoofed X-Forwarded-For from non-loopback and prefers right-most proxy hop", () => {
  const makeReq = (remoteAddress: string, headers: Record<string, string>) =>
    ({ socket: { remoteAddress }, headers }) as unknown as http.IncomingMessage;

  // Non-loopback connection ignores forwarded headers completely
  assert.equal(
    clientKey(makeReq("198.51.100.4", { "x-forwarded-for": "1.2.3.4", "x-real-ip": "5.6.7.8" })),
    "198.51.100.4"
  );

  // Loopback tunnel uses right-most non-loopback hop (cannot spoof left-most entry)
  assert.equal(
    clientKey(makeReq("127.0.0.1", { "x-forwarded-for": "9.9.9.9, 203.0.113.55, 127.0.0.1" })),
    "203.0.113.55"
  );
});

test("commandPolicy allows benign README grep while blocking bridge credential extraction", async () => {
  const { classifyCommand } = await import("../src/execution/commandPolicy.js");
  const benign = classifyCommand(
    "Get-Content 'D:\\\\Original Extension\\\\ai_mcp_bridge\\\\README.md' | Select-String -Pattern 'OAuth|token|rotation'"
  );
  assert.notEqual(benign.risk, "block", JSON.stringify(benign));

  for (const dangerous of [
    "Get-Content ~/.ai-mcp-bridge/auth-token",
    "echo $env:AI_MCP_BRIDGE_TOKEN",
    "type AppData\\Roaming\\Code\\User\\globalStorage\\ai-mcp-bridge\\auth-token",
  ]) {
    const res = classifyCommand(dangerous);
    assert.equal(res.risk, "block", dangerous);
  }
});

test("external access defaults OFF, enforces read vs write toggles, drive scope, symlinks, and bridge credential protection", async () => {
  const { startBridge } = await import("./helpers.js");
  const { driveLetterOf, normalizeAllowedDrives } = await import("../src/security/externalAccess.js");
  const b = await startBridge("turbo");
  const extParent = await fs.mkdtemp(path.join(os.tmpdir(), "aimcp-ext-sec-"));
  const extFile = path.join(extParent, "secret_note.txt");
  const dataDirToken = path.join(b.services.dataDir, "auth-token");
  await b.services.auth.ensureToken();
  await fs.writeFile(extFile, "external-hello\nline-two\n", "utf8");

  try {
    // 1. Default OFF blocks both external read and external write/commands
    assert.equal(b.services.externalAccess.allowExternalRead, false);
    assert.equal(b.services.externalAccess.allowExternalWrite, false);

    const readOff = await b.call("read_file", { path: extFile });
    assert.equal(readOff.isError, true);
    assert.match(readOff.content[0]?.text ?? "", /PATH_OUTSIDE_WORKSPACE/);

    const listOff = await b.call("list_dir", { path: extParent });
    assert.equal(listOff.isError, true);

    const writeOff = await b.call("write_file", { path: path.join(extParent, "new.txt"), content: "hi" });
    assert.equal(writeOff.isError, true);

    const cmdOff = await b.call("run_command", { command: "echo hi", cwd: extParent });
    assert.equal(cmdOff.isError, true);

    // 2. Read toggle ON allows read/list/search/diagnostics, still blocks write/edit/delete/commands
    b.services.setExternalAccess({ allowExternalRead: true, allowExternalWrite: false, allowedDrives: ["*"] });
    const readOn = await b.call("read_file", { path: extFile });
    assert.notEqual(readOn.isError, true, readOn.content[0]?.text);
    assert.match(readOn.content[0]?.text ?? "", /external-hello/);

    const listOn = await b.call("list_dir", { path: extParent });
    assert.notEqual(listOn.isError, true, listOn.content[0]?.text);
    assert.match(listOn.content[0]?.text ?? "", /secret_note\.txt/);

    const searchOn = await b.call("search", { query: "line-two", path: extParent });
    assert.notEqual(searchOn.isError, true, searchOn.content[0]?.text);
    assert.match(searchOn.content[0]?.text ?? "", /secret_note\.txt:2/);

    const stillNoWrite = await b.call("write_file", { path: extFile, content: "mutated" });
    assert.equal(stillNoWrite.isError, true);
    assert.match(stillNoWrite.content[0]?.text ?? "", /Allow external folder write/i);

    const stillNoEdit = await b.call("edit_file", { path: extFile, old_string: "external-hello", new_string: "x" });
    assert.equal(stillNoEdit.isError, true);

    const stillNoDel = await b.call("manage_fs", { action: "delete_file", path: extFile });
    assert.equal(stillNoDel.isError, true);

    const stillNoCmd = await b.call("run_command", { command: "node -e \"console.log(1)\"", cwd: extParent });
    assert.equal(stillNoCmd.isError, true);

    // 3. Drive scope restriction blocks other drives even when both toggles are ON
    b.services.setExternalAccess({ allowExternalRead: true, allowExternalWrite: true });
    const extDrive = driveLetterOf(extFile);
    if (process.platform === "win32" && extDrive) {
      const otherDrive = extDrive === "Z" ? "Y" : "Z";
      b.services.setExternalAccess({ allowedDrives: normalizeAllowedDrives([otherDrive]) });
      const blockedDriveRead = await b.call("read_file", { path: extFile });
      assert.equal(blockedDriveRead.isError, true);
      assert.match(blockedDriveRead.content[0]?.text ?? "", /Drive access denied/i);

      b.services.setExternalAccess({ allowedDrives: [extDrive] });
      const allowedDriveRead = await b.call("read_file", { path: extFile });
      assert.notEqual(allowedDriveRead.isError, true, allowedDriveRead.content[0]?.text);
    } else {
      b.services.setExternalAccess({ allowedDrives: [] });
      const blockedEmptyDrive = await b.call("read_file", { path: extFile });
      assert.equal(blockedEmptyDrive.isError, true);
      b.services.setExternalAccess({ allowedDrives: ["*"] });
    }

    // 4. Bridge credential storage (dataDir/auth-token) ALWAYS stays forbidden
    const readToken = await b.call("read_file", { path: dataDirToken });
    assert.equal(readToken.isError, true);
    assert.match(readToken.content[0]?.text ?? "", /forbidden/i);

    const linkPath = path.join(extParent, "token-link.txt");
    try {
      await fs.symlink(dataDirToken, linkPath);
      const readLink = await b.call("read_file", { path: linkPath });
      assert.equal(readLink.isError, true);
      assert.match(readLink.content[0]?.text ?? "", /forbidden|symlink|SYMLINK_ESCAPE/i);
    } catch {
      // Windows without Developer Mode may forbid creating file symlinks for non-admins; skip link test cleanly.
    }
  } finally {
    await fs.rm(extParent, { recursive: true, force: true }).catch(() => undefined);
    await b.close();
  }
});
