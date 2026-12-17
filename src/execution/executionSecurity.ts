import { classifyCommand, type CommandClassification } from "./commandPolicy.js";
import type { PermissionManager } from "../security/permissionManager.js";
import { BridgeError } from "../core/errors.js";

export async function authorizeCommand(
  permissions: PermissionManager,
  command: string,
  toolName: string
): Promise<CommandClassification> {
  if (permissions.isToolBlocked(toolName)) {
    throw new BridgeError("USER_PERMISSION_DENIED", "Command execution denied by permission policy.");
  }
  const classification = classifyCommand(command);
  if (classification.risk === "block") {
    throw new BridgeError(
      "COMMAND_BLOCKED",
      classification.reason ?? "Command is not allowed."
    );
  }
  const mustCheckPermission =
    classification.risk === "approval" ||
    permissions.isStrictMode() ||
    permissions.getToolPolicy(toolName) === "needs_approval";

  if (mustCheckPermission) {
    const decision = await permissions.requestCommandPermission(
      command,
      toolName,
      classification.reason
    );
    if (decision === "deny") {
      throw new BridgeError("USER_PERMISSION_DENIED", "Command execution denied by policy.");
    }
  }
  return classification;
}
