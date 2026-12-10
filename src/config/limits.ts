export interface BridgeLimits {
  maxReadFileSize: number;
  maxWriteFileSize: number;
  maxSearchFileSize: number;
}

export const DEFAULT_MAX_READ = 5 * 1024 * 1024;
export const DEFAULT_MAX_WRITE = 5 * 1024 * 1024;
export const DEFAULT_MAX_SEARCH = 2 * 1024 * 1024;

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadBridgeLimits(overrides?: Partial<BridgeLimits>): BridgeLimits {
  return {
    maxReadFileSize: overrides?.maxReadFileSize ?? readPositiveIntEnv("AI_BRIDGE_MAX_READ_BYTES", DEFAULT_MAX_READ),
    maxWriteFileSize: overrides?.maxWriteFileSize ?? readPositiveIntEnv("AI_BRIDGE_MAX_WRITE_BYTES", DEFAULT_MAX_WRITE),
    maxSearchFileSize: overrides?.maxSearchFileSize ?? readPositiveIntEnv("AI_BRIDGE_MAX_SEARCH_BYTES", DEFAULT_MAX_SEARCH),
  };
}
