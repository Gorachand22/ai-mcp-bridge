import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { startBridge } from "./helpers.js";

const HAS_PYTHON = spawnSync("python", ["--version"]).status === 0;

test("Indentation-safe edit_file & apply_patch (Python + Go + Move to + undo)", async () => {
  const b = await startBridge();
  try {
    const pySource = [
      "class Calculator:",
      "    precision = 2",
      "",
      "    def add(self, a, b):",
      "        result = a + b",
      "        if self.precision >= 0:",
      "            return round(result, self.precision)",
      "        return result",
      "",
      "    def divide(self, a, b):",
      "        if b == 0:",
      "            raise ValueError('zero')",
      "        return round(a / b, self.precision)",
      "",
    ].join("\n");

    await b.text("write_file", { path: "calc.py", content: pySource, create_only: true });

    // 1. edit_file fallback with 4-space old_string/new_string against 8-space file block
    const editRes = await b.text("edit_file", {
      path: "calc.py",
      old_string: "    if self.precision >= 0:\n        return round(result, self.precision)",
      new_string: "    if self.precision is not None and self.precision >= 0:\n        return round(result, self.precision)",
    });
    assert.ok(!editRes.includes("DIAGNOSTICS"), `Unexpected syntax error: ${editRes}`);
    const afterEdit = await fs.readFile(path.join(b.workspace, "calc.py"), "utf8");
    assert.ok(
      afterEdit.includes(
        "        if self.precision is not None and self.precision >= 0:\n            return round(result, self.precision)"
      ),
      `Indentation was not rebased:\n${afterEdit}`
    );

    // 2. edit_file patch_text with unprefixed context lines (l.slice(1) strips 1 space) + Move to
    await b.text("write_file", {
      path: "greeter.go",
      content: "package main\nfunc greet(n string) string {\n\treturn \"hi \" + n\n}\n",
      create_only: true,
    });
    const patchRes = await b.text("edit_file", {
      patch_text: [
        "*** Begin Patch",
        "*** Update File: calc.py",
        "@@ def divide",
        "        if b == 0:",
        "            raise ValueError('zero')",
        "-        return round(a / b, self.precision)",
        "+        return round(a / b, self.precision)  # ok",
        "*** Update File: greeter.go",
        "*** Move to: pkg/greeter_moved.go",
        "@@ func greet",
        " func greet(n string) string {",
        "-\treturn \"hi \" + n",
        "+\treturn \"hello \" + n",
        " }",
        "*** End Patch",
      ].join("\n"),
    });
    assert.ok(patchRes.includes("R greeter.go -> pkg/greeter_moved.go"), patchRes);
    assert.ok(!patchRes.includes("DIAGNOSTICS"), patchRes);

    const afterPatchPy = await fs.readFile(path.join(b.workspace, "calc.py"), "utf8");
    assert.ok(
      afterPatchPy.includes(
        "        if b == 0:\n            raise ValueError('zero')\n        return round(a / b, self.precision)  # ok"
      ),
      `apply_patch corrupted Python context indentation:\n${afterPatchPy}`
    );

    const oldExists = await fs.stat(path.join(b.workspace, "greeter.go")).then(() => true, () => false);
    const movedText = await fs.readFile(path.join(b.workspace, "pkg", "greeter_moved.go"), "utf8");
    assert.equal(oldExists, false);
    assert.ok(movedText.includes('return "hello " + n'));

    // undo_edit reverts BOTH the move and content edits in one operation
    await b.text("undo_edit", {});
    const restoredGo = await fs.readFile(path.join(b.workspace, "greeter.go"), "utf8");
    assert.ok(restoredGo.includes('return "hi " + n'));
    const movedStillExists = await fs
      .stat(path.join(b.workspace, "pkg", "greeter_moved.go"))
      .then(() => true, () => false);
    assert.equal(movedStillExists, false);
  } finally {
    await b.close();
  }
});

test("Python outline handles column-0 docstrings and replace_symbol_body auto-indents", async () => {
  const b = await startBridge();
  try {
    const src = [
      "class DocBox:",
      "    def alpha(self):",
      '        """Line 1',
      "Line 2 at column 0",
      '        Line 3"""',
      '        return "a"',
      "",
      "    def beta(self):",
      "        return 2",
      "",
    ].join("\n");
    await b.text("write_file", { path: "docbox.py", content: src, create_only: true });

    const outline = JSON.parse(await b.text("symbols", { action: "outline", path: "docbox.py" }));
    const docBox = outline.symbols.find((s: any) => s.name === "DocBox");
    const alpha = outline.symbols.find((s: any) => s.name === "alpha");
    const beta = outline.symbols.find((s: any) => s.name === "beta");
    assert.equal(docBox.endLine, 9);
    assert.equal(alpha.endLine, 6);
    assert.equal(beta.depth, 1);

    // Send 0-indented replacement for nested method DocBox/beta
    const rep = JSON.parse(
      await b.text("edit_file", {
        path: "docbox.py",
        symbol_action: "replace",
        symbol: "DocBox/beta",
        body: "def beta(self):\n    return 99",
      })
    );
    assert.equal(rep.diagnostics, undefined);
    const updated = await fs.readFile(path.join(b.workspace, "docbox.py"), "utf8");
    assert.ok(updated.includes("    def beta(self):\n        return 99"), updated);
  } finally {
    await b.close();
  }
});

test("dry_run previews & validates Python/JSON/TS errors without mutating disk", async () => {
  const b = await startBridge();
  try {
    await b.text("write_file", {
      path: "app.py",
      content: "def ok():\n    return 1\n",
      create_only: true,
    });

    // dry_run catches IndentationError before writing
    const dryErr = JSON.parse(
      await b.text("edit_file", {
        path: "app.py",
        start_line: 2,
        end_line: 2,
        new_content: "   return 1\n  bad = 2",
        dry_run: true,
      })
    );
    assert.equal(dryErr.dryRun, true);
    assert.ok(dryErr.diff.includes("+  bad = 2"));
    if (HAS_PYTHON) {
      assert.equal(dryErr.valid, false);
      assert.ok(dryErr.diagnostics.some((d: any) => d.line === 3 && d.source === "python-ast"));
    }

    // Real file must be completely unchanged
    const onDisk = await fs.readFile(path.join(b.workspace, "app.py"), "utf8");
    assert.equal(onDisk, "def ok():\n    return 1\n");

    // JSON diagnostics via dry_run + get_diagnostics
    const jsonDry = JSON.parse(
      await b.text("write_file", {
        path: "broken.json",
        content: '{\n  "a": 1,\n}',
        create_only: true,
        dry_run: true,
      })
    );
    assert.equal(jsonDry.valid, false);
    assert.equal(jsonDry.diagnostics[0].source, "json");

    // Real write with Python error reports DIAGNOSTICS immediately and in get_diagnostics
    if (HAS_PYTHON) {
      const lines30 = Array.from({ length: 30 }, (_, i) => `x_${i + 1} = ${i + 1}`).join("\n");
      const broken31 = `${lines30}\n    bad_indent = 42\n`;
      const writeMsg = await b.text("write_file", { path: "line31.py", content: broken31, create_only: true });
      assert.ok(writeMsg.includes("DIAGNOSTICS"), writeMsg);
      assert.ok(writeMsg.includes("L31:"), writeMsg);

      const diags = JSON.parse(await b.text("get_diagnostics", { file: "line31.py" }));
      assert.equal(diags.count, 1);
      assert.equal(diags.diagnostics[0].line, 31);
      assert.equal(diags.diagnostics[0].source, "python-ast");
    }
  } finally {
    await b.close();
  }
});

test("run_command dry_run and sandbox isolate workspace mutations", async () => {
  const b = await startBridge();
  try {
    await b.text("write_file", { path: "data.txt", content: "original\n", create_only: true });

    const dry = JSON.parse(
      await b.text("run_command", {
        command: "node -e \"console.log('hi')\"",
        dry_run: true,
        sandbox: true,
      })
    );
    assert.equal(dry.dryRun, true);
    assert.equal(dry.sandbox, true);

    const sandboxed = JSON.parse(
      await b.text("run_command", {
        command: `node -e "const fs=require('fs'); fs.writeFileSync('data.txt','mutated'); fs.writeFileSync('created_in_sandbox.txt','ok'); console.log('sandbox_ran')"`,
        sandbox: true,
      })
    );
    assert.equal(sandboxed.success, true);
    assert.equal(sandboxed.sandboxed, true);
    assert.ok(sandboxed.stdout.includes("sandbox_ran"));
    assert.ok(sandboxed.sandboxChangedFiles.modified.includes("data.txt"));
    assert.ok(sandboxed.sandboxChangedFiles.created.includes("created_in_sandbox.txt"));

    // Verify real workspace was untouched
    const realData = await fs.readFile(path.join(b.workspace, "data.txt"), "utf8");
    assert.equal(realData, "original\n");
    const createdReal = await fs
      .stat(path.join(b.workspace, "created_in_sandbox.txt"))
      .then(() => true, () => false);
    assert.equal(createdReal, false);
  } finally {
    await b.close();
  }
});

test("wait_for({ processId, port }) waits for port and list_local_servers detects server", async () => {
  const b = await startBridge();
  let procId = "";
  try {
    const started = JSON.parse(
      await b.text("process", {
        action: "start",
        command: `node -e "const h=require('http'); const s=h.createServer((q,r)=>r.end('ok')); s.listen(0,'127.0.0.1',()=>console.log('READY http://127.0.0.1:'+s.address().port)); setInterval(()=>{},10000);"`,
      })
    );
    procId = started.processId;

    const ready = JSON.parse(
      await b.text("wait_for", { processId: procId, pattern: "READY http://127\\.0\\.0\\.1:\\d+", seconds: 10 })
    );
    assert.equal(ready.met, true, JSON.stringify(ready));
    const portMatch = ready.process.outputTail.match(/127\.0\.0\.1:(\d+)/);
    assert.ok(portMatch, ready.process.outputTail);
    const port = Number(portMatch![1]);

    // wait_for with BOTH processId AND port must return port open
    const portCheck = JSON.parse(await b.text("wait_for", { processId: procId, port, seconds: 5 }));
    assert.equal(portCheck.met, true, JSON.stringify(portCheck));
    assert.equal(portCheck.port, port);
    assert.equal(portCheck.open, true);

    const servers = JSON.parse(await b.text("workspace", { view: "servers" }));
    assert.ok(
      servers.servers.some((s: any) => s.processId === procId && s.port === port),
      JSON.stringify(servers)
    );

    // process({ action: 'stop' }) without force must terminate the child tree and close the listening port
    const stopped = JSON.parse(await b.text("process", { action: "stop", processId: procId }));
    assert.equal(stopped.status, "stopped");
    procId = "";
    const afterStop = JSON.parse(await b.text("http_request", { method: "GET", url: `http://127.0.0.1:${port}/` }));
    assert.equal(afterStop.status, 0, `Server still alive after stop: ${JSON.stringify(afterStop)}`);
  } finally {
    if (procId) {
      await b.text("process", { action: "stop", processId: procId, force: true }).catch(() => undefined);
    }
    await b.close();
  }
});

test("read_file start_line/end_line, large-file outline hint, and parallel multi-tool calls", async () => {
  const b = await startBridge();
  try {
    const hundredLines = Array.from({ length: 100 }, (_, i) => `line_${i + 1} = ${i + 1}`).join("\n");
    await b.text("write_file", { path: "hundred.py", content: hundredLines });

    const slice = await b.text("read_file", { path: "hundred.py", start_line: 10, end_line: 18 });
    assert.ok(slice.includes("lines 10-18 of 100"), slice);
    assert.ok(slice.includes("10: line_10 = 10") && slice.includes("18: line_18 = 18"), slice);
    assert.ok(!slice.includes("9: line_9") && !slice.includes("19: line_19"), slice);

    // Unranged read of a >400-line Python file appends a compact symbol outline hint
    const bigPy = [
      ...Array.from({ length: 420 }, (_, i) => `v_${i + 1} = ${i + 1}`),
      "def final_helper():",
      "    return 123",
    ].join("\n");
    await b.text("write_file", { path: "huge.py", content: bigPy });
    const hugeHead = await b.text("read_file", { path: "huge.py" });
    assert.ok(hugeHead.includes("[Outline (1 symbols): final_helper (L421-422)]"), hugeHead);

    // Concurrent multi-tool calls succeed safely in parallel
    const [r1, r2, r3] = await Promise.all([
      b.text("read_file", { path: "hundred.py", start_line: 1, end_line: 5 }),
      b.text("symbols", { action: "outline", path: "huge.py" }),
      b.text("workspace", { view: "info" }),
    ]);
    assert.ok(r1.includes("lines 1-5 of 100"));
    assert.equal(JSON.parse(r2).symbols[0].name, "final_helper");
    assert.ok(JSON.parse(r3).workspaceRoot);
  } finally {
    await b.close();
  }
});

test("External repo workflow: read, edit, symbols, diagnostics, mkdir/move/undo, git, run_command", async () => {
  const { detectAvailableDrives, driveLetterOf } = await import("../src/security/externalAccess.js");
  const { execFileSync } = await import("node:child_process");
  const osMod = await import("node:os");
  const b = await startBridge("turbo");
  const extRepo = await fs.mkdtemp(path.join(osMod.tmpdir(), "aimcp-ext-repo-"));
  const extAlt = await fs.mkdtemp(path.join(osMod.tmpdir(), "aimcp-ext-alt-"));

  try {
    const drives = await detectAvailableDrives();
    assert.ok(drives.length >= 1, "should detect at least one system drive");

    const curDrive = driveLetterOf(extRepo);
    b.services.setExternalAccess({
      allowExternalRead: true,
      allowExternalWrite: true,
      allowedDrives: curDrive ? [curDrive] : ["*"],
    });

    // Initialize an external git repository outside workspace
    execFileSync("git", ["init"], { cwd: extRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Bridge Test"], { cwd: extRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "bridge@example.com"], { cwd: extRepo, stdio: "ignore" });
    const pyFile = path.join(extRepo, "calc.py");
    await fs.writeFile(pyFile, "def add(a, b):\n    return a + b\n", "utf8");
    execFileSync("git", ["add", "calc.py"], { cwd: extRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: extRepo, stdio: "ignore" });

    // bridge_health reflects external access policy
    const health = JSON.parse(await b.text("bridge_health"));
    assert.equal(health.externalAccess.allowRead, true);
    assert.equal(health.externalAccess.allowWrite, true);

    // Edit external Python file, inspect symbols + diagnostics, then git_read/git_write
    const editRes = await b.text("edit_file", {
      path: pyFile,
      old_string: "return a + b",
      new_string: "return (a + b",
    });
    assert.match(editRes, /DIAGNOSTICS/);

    const diagRes = JSON.parse(await b.text("get_diagnostics", { file: pyFile }));
    assert.ok(diagRes.count >= 1, JSON.stringify(diagRes));

    await b.text("edit_file", {
      path: pyFile,
      old_string: "return (a + b",
      new_string: "return a + b + 1",
    });
    const syms = JSON.parse(await b.text("symbols", { action: "find", path: extRepo, symbol: "add" }));
    assert.ok(syms.matches.some((m: { name: string }) => m.name === "add"), JSON.stringify(syms));

    const gitStatus = await b.text("git_read", { action: "status", path: extRepo });
    assert.match(gitStatus, /Modified: calc\.py/);

    await b.text("git_write", { action: "stage", path: extRepo, paths: ["calc.py"] });
    const commitOut = await b.text("git_write", { action: "commit", path: extRepo, message: "update add" });
    assert.match(commitOut, /update add/);

    // manage_fs mkdir + move across external folders + undo_edit
    const newDir = path.join(extRepo, "nested", "dir");
    await b.text("manage_fs", { action: "mkdir", path: newDir });
    const createdFile = path.join(newDir, "note.txt");
    const movedFile = path.join(extAlt, "note-moved.txt");
    await b.text("write_file", { path: createdFile, content: "hello external", create_only: true });
    await b.text("manage_fs", { action: "move", from: createdFile, to: movedFile });
    assert.equal(await fs.readFile(movedFile, "utf8"), "hello external");

    await b.text("undo_edit", {});
    assert.equal(await fs.readFile(createdFile, "utf8"), "hello external");

    // run_command in external directory
    const cmd = JSON.parse(
      await b.text("run_command", { command: "node -e \"console.log(process.cwd())\"", cwd: extRepo })
    );
    assert.equal(cmd.exitCode, 0);
    assert.equal(path.resolve(cmd.stdout.trim()).toLowerCase(), path.resolve(extRepo).toLowerCase());

    // cleanup inside external dirs via manage_fs
    await b.text("manage_fs", { action: "delete_dir", path: path.join(extRepo, "nested") });
    const gone = await fs.stat(path.join(extRepo, "nested")).then(() => true).catch(() => false);
    assert.equal(gone, false);
  } finally {
    await fs.rm(extRepo, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(extAlt, { recursive: true, force: true }).catch(() => undefined);
    await b.close();
  }
});
