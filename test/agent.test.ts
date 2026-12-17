import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { startBridge } from "./helpers.js";

test("annotations, wait_for (process/port/url/sleep) and bridge_health", async () => {
  const b = await startBridge();
  try {
    const { tools } = await b.client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    assert.equal(byName.get("read_file")?.annotations?.readOnlyHint, true);
    assert.equal(byName.get("manage_fs")?.annotations?.destructiveHint, true);
    assert.equal(byName.get("run_command")?.annotations?.openWorldHint, true);
    assert.equal(byName.get("edit_file")?.annotations?.readOnlyHint, false);
    assert.equal(byName.get("edit_file")?.annotations?.destructiveHint, false);
    for (const t of tools) assert.ok(t.annotations, `${t.name} has annotations`);

    // Plain sleep.
    const slept = JSON.parse(await b.text("wait_for", { seconds: 1 }));
    assert.equal(slept.met, true);
    assert.ok(slept.waitedSeconds >= 0.9);

    // Process: wait for a pattern in new output, then for exit (plus instant seconds=0 peek).
    const started = await b.text("process", {
      action: "start",
      command: `node -e "setTimeout(()=>console.log('READY 42'),1200);setTimeout(()=>process.exit(3),2500)"`,
    });
    const processId = JSON.parse(started).processId as string;
    const peek = JSON.parse(await b.text("wait_for", { processId, seconds: 0 }));
    assert.equal(peek.process.status, "running");
    const ready = JSON.parse(await b.text("wait_for", { processId, pattern: "READY [0-9]+", seconds: 20 }));
    assert.equal(ready.met, true, JSON.stringify(ready));
    assert.equal(ready.process.patternMatched, true);
    const exited = JSON.parse(await b.text("wait_for", { processId, seconds: 20 }));
    assert.equal(exited.met, true, JSON.stringify(exited));
    assert.equal(exited.process.exitCode, 3);

    // Timeout path tells the agent to keep looping.
    const notYet = JSON.parse(await b.text("wait_for", { port: 1, seconds: 1 }));
    assert.equal(notYet.met, false);
    assert.match(notYet.next, /wait_for again/);

    // Port + localhost URL.
    const srv = http.createServer((_q, r) => r.end("ok")).listen(0, "127.0.0.1");
    await new Promise((r) => srv.once("listening", r));
    const port = (srv.address() as { port: number }).port;
    assert.equal(JSON.parse(await b.text("wait_for", { port, seconds: 5 })).met, true);
    assert.equal(JSON.parse(await b.text("wait_for", { url: `http://127.0.0.1:${port}/`, seconds: 5 })).met, true);
    srv.close();
    const remote = await b.call("wait_for", { url: "https://example.com", seconds: 1 });
    assert.equal(remote.isError, true, "internet URLs are refused");

    const health = JSON.parse(await b.text("bridge_health"));
    assert.equal(health.status, "ok");
    assert.equal(health.permissionMode, "turbo");
    assert.ok(health.whatThisMeansForYou);
    assert.ok(typeof health.toolchain.ffmpeg === "boolean");
    if (health.toolchain.python) assert.ok(!/windowsapps/i.test(health.toolchain.python));
    if (spawnSync("python", ["--version"]).status === 0) assert.match(health.toolchain.python ?? "", /Python [0-9]/, "python is reported when installed");
  } finally {
    await b.close();
  }
});

test("Local MCP Hub expands ${workspaceFolder} and stays lazy (3 discovery tools only)", async () => {
  const b = await startBridge();
  try {
    const dummy = path.resolve("test/fixtures/dummyMcp.mjs");
    await b.services.hub.saveConfigJson(
      JSON.stringify({
        mcpServers: {
          dummy: {
            command: process.execPath,
            args: [dummy, "--project", "${workspaceFolder}"],
            cwd: "${workspaceFolder}",
            env: { WS_ROOT: "${workspaceFolder}" },
            startupTimeoutSeconds: 60,
          },
        },
      })
    );
    const info = JSON.parse(
      JSON.parse(await b.text("call_local_mcp_tool", { server: "dummy", tool: "env_info", arguments: {} })).content?.[0]?.text ??
        (await b.text("call_local_mcp_tool", { server: "dummy", tool: "env_info", arguments: {} }))
    );
    const ws = await fs.realpath(b.workspace);
    assert.equal((await fs.realpath(info.cwd)).toLowerCase(), ws.toLowerCase());
    assert.equal(info.args.at(-1).toLowerCase(), b.workspace.toLowerCase());
    assert.equal(info.wsRoot.toLowerCase(), b.workspace.toLowerCase());

    // Downstream tools are NOT added to the main tool list: only the 3 discovery tools appear.
    const names = (await b.client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes("discover_local_mcps") && names.includes("call_local_mcp_tool"));
    assert.ok(!names.includes("env_info") && !names.includes("ping_echo"));
  } finally {
    await b.close();
  }
});

test("Hub accepts a server block pasted outside mcpServers and the VS Code 'servers' shape", async () => {
  const b = await startBridge();
  try {
    const dummy = path.resolve("test/fixtures/dummyMcp.mjs");
    const snap = await b.services.hub.saveConfigJson(
      JSON.stringify({
        mcpServers: { inside: { command: process.execPath, args: [dummy] } },
        servers: { vscodeStyle: { command: process.execPath, args: [dummy] } },
        outside: { command: process.execPath, args: [dummy] },
      })
    );
    assert.deepEqual(snap.servers.map((s) => s.name).sort(), ["inside", "outside", "vscodeStyle"]);
    const saved = JSON.parse(b.services.hub.getRawConfigJson());
    assert.deepEqual(Object.keys(saved), ["mcpServers"], "saved config is normalized");
    await assert.rejects(b.services.hub.saveConfigJson(JSON.stringify({ hello: 1 })), /mcpServers/);
  } finally {
    await b.close();
  }
});
