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
