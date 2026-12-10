export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType?: string; blob: string } };

export interface McpTextResult {
  [x: string]: unknown;
  content: McpContentBlock[];
  isError?: boolean;
}

export const DEFAULT_MAX_OUTPUT_CHARS = 48_000;

export function okText(text: string): McpTextResult {
  return { content: [{ type: "text" as const, text }] };
}

export function compactJson(value: unknown): string {
  return JSON.stringify(value);
}

export function okCompactJson(value: unknown, maxChars = DEFAULT_MAX_OUTPUT_CHARS): McpTextResult {
  const json = compactJson(value);
  return okText(capOutputText(json, maxChars));
}

export function capOutputText(text: string, maxChars = DEFAULT_MAX_OUTPUT_CHARS): string {
  if (text.length <= maxChars) {
    return text;
  }
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n\n[Truncated ${omitted} chars; narrow scope or pass offset/limit/cursor.]`;
}
