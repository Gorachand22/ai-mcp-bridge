import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { startBridge } from "./helpers.js";

test("undo_edit restores a whole multi-file operation, deletes and moves in one call", async () => {
  const b = await startBridge();
  const read = (p: string) => fs.readFile(path.join(b.workspace, p), "utf8");
  try {
    await b.call("create_file", { path: "a.txt", content: "A1\n" });
    await b.call("create_file", { path: "b.txt", content: "B1\n" });

    // One apply_patch touching two files = one operation.
    const patch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@",
      "-A1",
      "+A2",
      "*** Update File: b.txt",
      "@@",
      "-B1",
      "+B2",
      "*** End Patch",
    ].join("\n");
    const applied = await b.call("apply_patch", { patch_text: patch });
    assert.ok(!applied.isError, JSON.stringify(applied));
    assert.equal(await read("a.txt"), "A2\n");

    const listed = JSON.parse(await b.text("undo_edit", { list: true }));
    assert.equal(listed.operations[0].tool, "apply_patch");
    assert.equal(listed.operations[0].files.length, 2);

    // A single undo restores both files.
    await b.call("undo_edit", {});
    assert.equal(await read("a.txt"), "A1\n");
    assert.equal(await read("b.txt"), "B1\n");

    // delete_file is undoable for text files.
    await b.call("delete_file", { path: "a.txt" });
    await assert.rejects(read("a.txt"));
    await b.call("undo_edit", { path: "a.txt" });
    assert.equal(await read("a.txt"), "A1\n");

    // move_path is undoable.
    const mv = await b.call("move_path", { from: "b.txt", to: "sub/b2.txt" });
    assert.ok(!mv.isError, JSON.stringify(mv));
    await b.call("undo_edit", {});
    assert.equal(await read("b.txt"), "B1\n");

    // steps: undo two create operations at once (latest first).
    await b.call("create_file", { path: "c.txt", content: "C" });
    await b.call("create_file", { path: "d.txt", content: "D" });
    await b.call("undo_edit", { steps: 2 });
    await assert.rejects(read("c.txt"));
    await assert.rejects(read("d.txt"));
  } finally {
    await b.close();
  }
});
