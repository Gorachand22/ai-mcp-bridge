/**
 * All size/time limits in one place. Every value can be overridden with an environment
 * variable (positive integers only) or programmatically through AppServices options.
 */

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveLimits<T extends object>(
  defaults: T,
  envNames: { [K in keyof T]: string },
  overrides?: Partial<T>
): T {
  const out = { ...defaults };
  for (const key of Object.keys(defaults) as (keyof T)[]) {
    const override = overrides?.[key];
    out[key] = (override ?? readPositiveIntEnv(envNames[key], defaults[key] as number)) as T[keyof T];
  }
  return out;
}

// ---- Filesystem limits -------------------------------------------------------------------

export interface BridgeLimits {
  maxReadFileSize: number;
  maxWriteFileSize: number;
  maxSearchFileSize: number;
}

export const BRIDGE_LIMIT_DEFAULTS: BridgeLimits = {
  maxReadFileSize: 5 * 1024 * 1024,
  maxWriteFileSize: 5 * 1024 * 1024,
  maxSearchFileSize: 2 * 1024 * 1024,
};

export function loadBridgeLimits(overrides?: Partial<BridgeLimits>): BridgeLimits {
  return resolveLimits(
    BRIDGE_LIMIT_DEFAULTS,
    {
      maxReadFileSize: "AI_BRIDGE_MAX_READ_BYTES",
      maxWriteFileSize: "AI_BRIDGE_MAX_WRITE_BYTES",
      maxSearchFileSize: "AI_BRIDGE_MAX_SEARCH_BYTES",
    },
    overrides
  );
}

// ---- Execution limits --------------------------------------------------------------------

export interface ExecutionLimits {
  defaultCommandTimeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  maxProcessOutputBytes: number;
  maxManagedProcesses: number;
  maxConcurrentCommands: number;
  httpTimeoutMs: number;
  maxHttpResponseBytes: number;
  defaultTestTimeoutMs: number;
}

export const EXECUTION_LIMIT_DEFAULTS: ExecutionLimits = {
  defaultCommandTimeoutMs: 120_000,
  maxStdoutBytes: 512 * 1024,
  maxStderrBytes: 256 * 1024,
  maxProcessOutputBytes: 1024 * 1024,
  maxManagedProcesses: 16,
  maxConcurrentCommands: 4,
  httpTimeoutMs: 10_000,
  maxHttpResponseBytes: 512 * 1024,
  defaultTestTimeoutMs: 300_000,
};

export function loadExecutionLimits(overrides?: Partial<ExecutionLimits>): ExecutionLimits {
  return resolveLimits(
    EXECUTION_LIMIT_DEFAULTS,
    {
      defaultCommandTimeoutMs: "AI_BRIDGE_CMD_TIMEOUT_MS",
      maxStdoutBytes: "AI_BRIDGE_MAX_STDOUT_BYTES",
      maxStderrBytes: "AI_BRIDGE_MAX_STDERR_BYTES",
      maxProcessOutputBytes: "AI_BRIDGE_MAX_PROCESS_BYTES",
      maxManagedProcesses: "AI_BRIDGE_MAX_PROCESSES",
      maxConcurrentCommands: "AI_BRIDGE_MAX_CONCURRENT_CMDS",
      httpTimeoutMs: "AI_BRIDGE_HTTP_TIMEOUT_MS",
      maxHttpResponseBytes: "AI_BRIDGE_MAX_HTTP_BYTES",
      defaultTestTimeoutMs: "AI_BRIDGE_TEST_TIMEOUT_MS",
    },
    overrides
  );
}
