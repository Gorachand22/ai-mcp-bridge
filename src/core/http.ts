import type { IncomingMessage, ServerResponse } from "node:http";

/** Reads a request body as UTF-8 text, rejecting once `maxBytes` is exceeded. */
export function readBodyString(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;

    req.on("data", (chunk: Buffer) => {
      if (aborted) return;
      size += chunk.length;
      if (size > maxBytes) {
        aborted = true;
        reject(new HttpBodyError(413, "Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!aborted) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (!aborted) reject(err);
    });
  });
}

/** Reads and parses a JSON body. Resolves `undefined` for an empty body. */
export async function readJsonBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  const raw = await readBodyString(req, maxBytes);
  if (!raw.trim()) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpBodyError(400, "Malformed JSON body");
  }
}

export class HttpBodyError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export function sendJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

export function setCorsHeaders(res: ServerResponse): void {
  // Bearer-token API (no cookies), so a wildcard origin does not expose credentials.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Mcp-Session-Id, mcp-session-id, Mcp-Protocol-Version, Last-Event-ID, Authorization, X-AI-Bridge-Token, X-Api-Key"
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, mcp-session-id, WWW-Authenticate");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
}
