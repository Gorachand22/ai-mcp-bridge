import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

/**
 * Identity of the MCP tool call currently executing. Every file change recorded during one
 * call shares this id, so a single undo restores the whole operation (multi-file rename,
 * apply_patch, move, ...) atomically.
 */
interface ToolCallFrame {
  id: string;
  tool: string;
  client: string;
}

const store = new AsyncLocalStorage<ToolCallFrame>();

export function runInToolCall<T>(tool: string, client: string, fn: () => T): T {
  return store.run({ id: randomUUID(), tool, client }, fn);
}

export function currentToolCall(): ToolCallFrame | undefined {
  return store.getStore();
}
