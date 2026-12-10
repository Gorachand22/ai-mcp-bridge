import {
  EXECUTION_LIMIT_DEFAULTS,
  type ExecutionLimits,
} from "./executionLimitsDefaults.js";

export type { ExecutionLimits } from "./executionLimitsDefaults.js";
export { EXECUTION_LIMIT_DEFAULTS } from "./executionLimitsDefaults.js";

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadExecutionLimits(overrides?: Partial<ExecutionLimits>): ExecutionLimits {
  return {
    defaultCommandTimeoutMs:
      overrides?.defaultCommandTimeoutMs ??
      readPositiveIntEnv("AI_BRIDGE_CMD_TIMEOUT_MS", EXECUTION_LIMIT_DEFAULTS.defaultCommandTimeoutMs),
    maxStdoutBytes:
      overrides?.maxStdoutBytes ??
      readPositiveIntEnv("AI_BRIDGE_MAX_STDOUT_BYTES", EXECUTION_LIMIT_DEFAULTS.maxStdoutBytes),
    maxStderrBytes:
      overrides?.maxStderrBytes ??
      readPositiveIntEnv("AI_BRIDGE_MAX_STDERR_BYTES", EXECUTION_LIMIT_DEFAULTS.maxStderrBytes),
    maxProcessOutputBytes:
      overrides?.maxProcessOutputBytes ??
      readPositiveIntEnv("AI_BRIDGE_MAX_PROCESS_BYTES", EXECUTION_LIMIT_DEFAULTS.maxProcessOutputBytes),
    maxManagedProcesses:
      overrides?.maxManagedProcesses ??
      readPositiveIntEnv("AI_BRIDGE_MAX_PROCESSES", EXECUTION_LIMIT_DEFAULTS.maxManagedProcesses),
    maxConcurrentCommands:
      overrides?.maxConcurrentCommands ??
      readPositiveIntEnv("AI_BRIDGE_MAX_CONCURRENT_CMDS", EXECUTION_LIMIT_DEFAULTS.maxConcurrentCommands),
    httpTimeoutMs:
      overrides?.httpTimeoutMs ??
      readPositiveIntEnv("AI_BRIDGE_HTTP_TIMEOUT_MS", EXECUTION_LIMIT_DEFAULTS.httpTimeoutMs),
    maxHttpResponseBytes:
      overrides?.maxHttpResponseBytes ??
      readPositiveIntEnv("AI_BRIDGE_MAX_HTTP_BYTES", EXECUTION_LIMIT_DEFAULTS.maxHttpResponseBytes),
    defaultTestTimeoutMs:
      overrides?.defaultTestTimeoutMs ??
      readPositiveIntEnv("AI_BRIDGE_TEST_TIMEOUT_MS", EXECUTION_LIMIT_DEFAULTS.defaultTestTimeoutMs),
  };
}
