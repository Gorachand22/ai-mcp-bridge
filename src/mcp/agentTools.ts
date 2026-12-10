import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { BridgeError } from "../core/errors.js";
import { detectPython } from "../execution/environmentInfo.js";
import { hasFfmpeg } from "../media/ffmpeg.js";
import { MCP_TOOL_DEFINITIONS } from "../security/toolPermissions.js";
import { SERVER_VERSION } from "../version.js";
import { okCompactJson } from "./response.js";
import { runTool, type ToolHandlersContext } from "./toolRuntime.js";

/*
 * Tools that keep a web chat agent productive inside a single turn.
 *
 * Web chat apps (ChatGPT, Claude.ai, Gemini) never wake up on their own: once the model ends
 * its reply, nothing happens until the user writes again. So instead of "start a build and
 * come back later", the model must stay in its turn and wait. wait_for blocks server-side
 * (cheap: no tokens spent while waiting) until a condition is met or a bounded slice of time
 * passes, then returns what changed, so the model can loop: wait_for → inspect → wait_for.
 */

const MAX_WAIT_SECONDS = 120;
const POLL_MS = 500;

type ProgressExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(800, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function assertLocalUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BridgeError("INVALID_ARGUMENT", `Invalid url: ${raw}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!["localhost", "127.0.0.1", "::1"].includes(host) && !host.endsWith(".localhost")) {
    throw new BridgeError("INVALID_ARGUMENT", "wait_for url must be a localhost URL (use your own web tools for the internet).");
  }
  return url;
}

async function urlStatus(url: URL): Promise<number | null> {
  try {
    const res = await fetch(url, { method: "GET", signal: AbortSignal.timeout(2500), redirect: "manual" });
    await res.body?.cancel().catch(() => undefined);
    return res.status;
  } catch {
    return null;
  }
}

function tailLines(text: string, n: number): string {
  const lines = text.split(/\r?\n/);
  return lines.slice(-n).join("\n");
}

export function registerAgentTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "wait_for",
    {
      description:
        "Wait (server-side, no tokens used) until a condition is true or `seconds` pass, then report. Use this instead of ending your turn while a build, test, " +
        "server or download runs: you will NOT be woken up later, so keep looping wait_for → inspect → wait_for in the same turn until the work is done. " +
        "Conditions: processId (exit, or `pattern` regex in new output), port (local TCP port accepts connections), url (localhost URL answers < 500), " +
        "path (workspace file exists). With no condition it is a plain sleep.",
      inputSchema: {
        seconds: z.number().min(1).max(MAX_WAIT_SECONDS).optional().describe(`Max time to wait in this call (default 30, max ${MAX_WAIT_SECONDS})`),
        processId: z.string().optional().describe("Managed process from start_process / run_command background"),
        pattern: z.string().max(500).optional().describe("Regex to look for in the process's new stdout/stderr"),
        port: z.number().int().min(1).max(65535).optional().describe("Wait until 127.0.0.1:<port> accepts TCP connections"),
        url: z.string().optional().describe("Wait until this localhost URL responds with status < 500"),
        path: z.string().optional().describe("Wait until this workspace-relative file exists"),
      },
    },
    async (args, extra: ProgressExtra) =>
      runTool(ctx, "wait_for", args.processId ?? args.url ?? args.path ?? (args.port ? `port ${args.port}` : "sleep"), async () => {
        const limit = (args.seconds ?? 30) * 1000;
        const started = Date.now();
        let regex: RegExp | undefined;
        if (args.pattern) {
          try {
            regex = new RegExp(args.pattern, "m");
          } catch (err) {
            throw new BridgeError("INVALID_ARGUMENT", `Invalid pattern: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        const url = args.url ? assertLocalUrl(args.url) : undefined;
        const filePath = args.path ? await ctx.services.security.resolvePath(args.path) : undefined;
        const procs = ctx.services.processes;
        let cursors: { out: number; err: number } | undefined;
        if (args.processId) {
          try {
            const first = procs.readOutput(args.processId, 1, 1);
            cursors = { out: first.stdoutCursor, err: first.stderrCursor };
          } catch {
            throw new BridgeError("PROCESS_NOT_FOUND", `No managed process ${args.processId}. Use list_processes.`);
          }
        }
        const conditions = [args.processId, args.port, url, filePath].filter((c) => c !== undefined).length;
        const progressToken = extra?._meta?.progressToken;
        let lastProgress = started;

        const check = async (): Promise<{ met: boolean; detail: Record<string, unknown> }> => {
          if (args.processId && cursors) {
            const slice = procs.readOutput(args.processId, undefined, 64 * 1024, cursors.out, cursors.err);
            const fresh = `${slice.stdout}${slice.stderr ? `\n${slice.stderr}` : ""}`;
            const matched = regex ? regex.test(fresh) : false;
            const exited = slice.status !== "running";
            return {
              met: regex ? matched || exited : exited,
              detail: {
                process: {
                  status: slice.status,
                  exitCode: slice.exitCode,
                  patternMatched: regex ? matched : undefined,
                  newOutputTail: tailLines(fresh, 40),
                  stdoutCursor: slice.stdoutCursor,
                  stderrCursor: slice.stderrCursor,
                },
              },
            };
          }
          if (args.port) {
            const open = await portOpen(args.port);
            return { met: open, detail: { port: args.port, open } };
          }
          if (url) {
            const status = await urlStatus(url);
            return { met: status !== null && status < 500, detail: { url: url.toString(), status } };
          }
          if (filePath) {
            const exists = await filePath.fs.fileExists(filePath.relativePath);
            return { met: exists, detail: { path: filePath.displayPath, exists } };
          }
          return { met: false, detail: {} };
        };

        let state = await check();
        while (!state.met && Date.now() - started < limit && !extra?.signal?.aborted) {
          await sleep(Math.min(POLL_MS, limit - (Date.now() - started)), extra?.signal);
          if (conditions > 0) state = await check();
          // Progress notifications keep long waits alive for clients that reset timeouts on progress.
          if (progressToken !== undefined && Date.now() - lastProgress > 5000) {
            lastProgress = Date.now();
            await extra
              .sendNotification({
                method: "notifications/progress",
                params: { progressToken, progress: Date.now() - started, total: limit, message: "waiting" },
              })
              .catch(() => undefined);
          }
        }
        if (conditions === 0) state = { met: true, detail: { slept: true } };

        const waitedSeconds = Math.round((Date.now() - started) / 100) / 10;
        return okCompactJson({
          met: state.met,
          waitedSeconds,
          ...state.detail,
          next: state.met
            ? undefined
            : "Not done yet. Call wait_for again with the same arguments to keep waiting (stay in this turn; you will not be woken up later).",
        });
      })
  );

  server.registerTool(
    "bridge_health",
    {
      description:
        "Self-check of this bridge: version, permission mode and what it means for you, workspace and git, toolchain (node, git, python, ffmpeg), " +
        "Local MCP Hub servers, limits, undo history and running processes. Call it first in a new chat or when something behaves unexpectedly.",
      inputSchema: {},
    },
    async () =>
      runTool(ctx, "bridge_health", undefined, async () => {
        const s = ctx.services;
        const checks: Record<string, unknown> = {};

        const tmp = path.join(os.tmpdir(), `aimcp-health-${process.pid}-${Date.now()}.txt`);
        try {
          await fs.writeFile(tmp, "ok", "utf8");
          checks.tempFileIo = (await fs.readFile(tmp, "utf8")) === "ok";
        } catch {
          checks.tempFileIo = false;
        } finally {
          await fs.rm(tmp, { force: true }).catch(() => undefined);
        }

        const [ffmpeg, python, gitBranch] = await Promise.all([
          hasFfmpeg(),
          detectPython(),
          s.git.branch().then((b) => b.split("\n")[0] ?? "").catch(() => null),
        ]);
        const hub = s.hub.getSnapshot();
        const perms = s.toolPermissions.snapshot();
        const blocked = MCP_TOOL_DEFINITIONS.filter((t) => perms[t.name] === "blocked").map((t) => t.name);
        const modeHelp: Record<string, string> = {
          turbo: "Every enabled tool runs without asking. Work autonomously.",
          ask: "Reads/edits run freely. Shell commands (except safe ones like git status, npm test), deletes, moves and sensitive files wait for the user to click Allow in VS Code; a denial is final.",
          strict: "Only non-risky tool calls run; shell commands, deletes and sensitive files are refused.",
          "read-only": "Only read/inspect tools work. Do not attempt edits.",
        };

        return okCompactJson({
          status: Object.values(checks).every(Boolean) ? "ok" : "degraded",
          version: SERVER_VERSION,
          client: ctx.getClientLabel(),
          permissionMode: s.permissionMode,
          whatThisMeansForYou: modeHelp[s.permissionMode],
          workspace: {
            roots: s.workspace.roots.map((r) => ({ name: r.name, path: r.path })),
            gitBranch: gitBranch || null,
          },
          toolchain: {
            node: process.version,
            platform: `${process.platform}-${process.arch}`,
            ffmpeg,
            python: python ? `${python.version} (${python.path})` : null,
          },
          media: {
            images: ffmpeg ? "any size/format, auto-downscaled" : "png/jpg/webp/gif up to 5 MB (install ffmpeg for more)",
            video: ffmpeg ? "any size: overview, keyframes, clip" : "unavailable without ffmpeg",
            audio: ffmpeg ? "any length via compact speech encoding" : "small files only",
          },
          tools: { builtin: MCP_TOOL_DEFINITIONS.length, blocked },
          localMcpHub: hub.servers.map((srv) => ({
            name: srv.name,
            enabled: srv.enabled,
            status: srv.status,
            tools: srv.enabledToolCount,
            error: srv.error,
          })),
          limits: {
            commandTimeoutMs: s.executionLimits.defaultCommandTimeoutMs,
            maxReadBytes: s.limits.maxReadFileSize,
            maxWaitSecondsPerCall: MAX_WAIT_SECONDS,
          },
          undoOperations: s.editHistory.listOperations(50).length,
          processes: s.processes.list().map((p) => ({ id: p.processId, status: p.status, command: p.command.slice(0, 80) })),
          checks,
          tips: [
            "Long jobs: start_process, then loop wait_for(processId) in this same turn.",
            "Mistake? undo_edit({}) reverts the whole last operation; undo_edit({list:true}) shows history.",
            hub.servers.length ? "More tools: discover_local_mcps -> list_local_mcp_tools(namesOnly) -> call_local_mcp_tool." : undefined,
          ].filter(Boolean),
        });
      })
  );
}
