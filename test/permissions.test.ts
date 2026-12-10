import test from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import { Logger } from "../src/logger.js";
import { PermissionManager, type ApprovalRequest, type PermissionMode } from "../src/security/permissionManager.js";
import { ToolPermissionStore } from "../src/security/toolPermissions.js";
import { classifyCommand } from "../src/execution/commandPolicy.js";

function makeManager(mode: PermissionMode, answers: Array<"allow" | "allow-session" | "deny"> | null) {
  const asked: ApprovalRequest[] = [];
  const store = new ToolPermissionStore(path.join(os.tmpdir(), `aimcp-perm-${Date.now()}-${Math.random()}`));
  const approver = answers
    ? async (req: ApprovalRequest) => {
        asked.push(req);
        return answers.shift() ?? "deny";
      }
    : undefined;
  const pm = new PermissionManager(new Logger("perm-test", true), () => "tester", store, mode, () => approver);
  return { pm, asked, store };
}

test("ask mode: routine edits pass, risky actions prompt, session allow is remembered", async () => {
  const { pm, asked } = makeManager("ask", ["deny", "allow-session", "allow"]);

  assert.equal(await pm.requestWritePermission("src/a.ts", "", "x"), "allow");
  assert.equal(await pm.requestReadPermission("src/a.ts"), "allow-once");
  assert.equal(asked.length, 0, "routine work must not prompt");

  assert.equal(await pm.requestCommandPermission("npm install left-pad", "run_command"), "deny");
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.toolName, "run_command");

  assert.equal(await pm.requestCommandPermission("npm install zod", "run_command"), "allow");
  // Same command family (npm) is now allowed for the session without prompting.
  assert.equal(await pm.requestCommandPermission("npm run dev", "run_command"), "allow");
  assert.equal(asked.length, 2);
  // A different family still prompts.
  assert.equal(await pm.requestCommandPermission("docker ps", "run_command"), "allow");
  assert.equal(asked.length, 3);

  // Sensitive files prompt (answers exhausted → deny).
  assert.equal(await pm.requestReadPermission(".env"), "deny");
});

test("ask mode without an approver (headless) denies risky actions", async () => {
  const { pm } = makeManager("ask", null);
  assert.equal(await pm.requestDeletePermission("src/a.ts"), "deny");
  assert.equal(await pm.requestWritePermission("src/a.ts", "", "x"), "allow");
});

test("strict, read-only and turbo modes", async () => {
  const strict = makeManager("strict", ["allow"]);
  assert.equal(await strict.pm.requestCommandPermission("ls", "run_command"), "deny");
  assert.equal(strict.asked.length, 0);

  const ro = makeManager("read-only", null);
  assert.equal(ro.pm.isToolBlocked("write_file"), true);
  assert.equal(ro.pm.isToolBlocked("read_file"), false);

  const turbo = makeManager("turbo", null);
  assert.equal(await turbo.pm.requestDeletePermission("src/a.ts"), "allow");
});

test("command tripwires", () => {
  for (const cmd of [
    'node -e "console.log(process.env)"',
    "python -c \"import os; print(os.environ)\"",
    "[Environment]::GetEnvironmentVariables()",
    "type C:\Users\me\AppData\auth-token",
    "powershell -enc SQBFAFgAIAAoAE4AZQB3AC0ATwBiAGoAZQBjAHQAIABOAGUAdAAuAFcAZQBiAEMAbABpAGUAbgB0ACkA",
    "printenv",
  ]) {
    assert.equal(classifyCommand(cmd).risk, "block", cmd);
  }
  assert.equal(classifyCommand("git status").risk, "safe");
  assert.equal(classifyCommand("npm run build").risk, "safe");
  assert.equal(classifyCommand("npm install").risk, "approval");
});
