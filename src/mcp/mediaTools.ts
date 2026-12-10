import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError } from "../core/errors.js";
import {
  encodeAudio,
  encodeClip,
  extractFrame,
  hasFfmpeg,
  probeMedia,
  renderWaveform,
  shrinkImage,
  tileFrames,
  withTempDir,
  type MediaProbe,
} from "../media/ffmpeg.js";
import type { McpContentBlock, McpTextResult } from "./response.js";
import { runTool, validateAuthorizedRead, type ToolHandlersContext } from "./toolRuntime.js";

/*
 * Media design for web chat clients (ChatGPT, Claude.ai, Gemini, ...):
 * - Source files can be huge (GBs). ffmpeg seeks inside them, nothing is loaded into memory.
 * - What goes back is always shrunk to a payload the model can take: downscaled images,
 *   contact sheets, compact mono speech audio, or a re-encoded clip that fits `maxBytes`.
 * - Every answer carries a short "next" plan (time windows) so the model can zoom in
 *   progressively instead of asking for the whole file.
 * Most chat UIs only consume image + text blocks from tools, so images are the universal path;
 * audio blocks and video resources are attached for clients that understand them.
 */

const MB = 1024 * 1024;
const MAX_SOURCE_BYTES = Number(process.env.AI_BRIDGE_MAX_MEDIA_BYTES) > 0 ? Number(process.env.AI_BRIDGE_MAX_MEDIA_BYTES) : 4096 * MB;

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".avif": "image/avif",
  ".heic": "image/heic",
};
/** Formats every vision model accepts as-is. Others are converted. */
const PASSTHROUGH_IMAGE = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const AUDIO_MIME: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".opus": "audio/opus",
  ".webm": "audio/webm",
  ".wma": "audio/x-ms-wma",
};
const VIDEO_MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".m4v": "video/x-m4v",
  ".wmv": "video/x-ms-wmv",
  ".flv": "video/x-flv",
  ".3gp": "video/3gpp",
};

const IMAGE_PASSTHROUGH_MAX = 3.5 * MB;
const IMAGE_BATCH_BUDGET = 16 * MB;
const SPEECH_KBPS = 32;
const SPEECH_RATE = 16_000;
const SPEECH_BYTES_PER_SEC = (SPEECH_KBPS * 1000) / 8;

function ext(p: string): string {
  return path.extname(p).toLowerCase();
}

function round(n: number, d = 2): number {
  const f = 10 ** d;
  return Math.round(n * f) / f;
}

function json(value: unknown): McpContentBlock {
  return { type: "text", text: JSON.stringify(value) };
}

async function requireFfmpeg(feature: string): Promise<void> {
  if (!(await hasFfmpeg())) {
    throw new BridgeError("OPERATION_NOT_SUPPORTED", `${feature} needs ffmpeg + ffprobe on PATH (https://ffmpeg.org/download.html).`);
  }
}

function asBridgeError(err: unknown): never {
  if (err instanceof BridgeError) throw err;
  throw new BridgeError("OPERATION_NOT_SUPPORTED", err instanceof Error ? err.message : String(err));
}

/** Splits [start, end) into windows of at most `size` seconds, for "next step" hints. */
function windows(start: number, end: number, size: number, max = 8): Array<{ startSeconds: number; durationSeconds: number }> {
  const out = [];
  for (let s = start; s < end - 0.05 && out.length < max; s += size) {
    out.push({ startSeconds: round(s, 1), durationSeconds: round(Math.min(size, end - s), 1) });
  }
  return out;
}

async function resolveMedia(ctx: ToolHandlersContext, filePath: string, table: Record<string, string>, kind: string) {
  const resolved = await validateAuthorizedRead(ctx, filePath, MAX_SOURCE_BYTES);
  const mime = table[ext(resolved.displayPath)];
  if (!mime) {
    throw new BridgeError(
      "OPERATION_NOT_SUPPORTED",
      `Unsupported ${kind} extension '${ext(resolved.displayPath)}' for ${resolved.displayPath}. Supported: ${Object.keys(table).join(", ")}`
    );
  }
  const absPath = await resolved.fs.resolveRelativePath(resolved.relativePath);
  return { resolved, mime, absPath, size: resolved.size };
}

// ---------------------------------------------------------------------------------- images

async function loadImageForModel(
  absPath: string,
  displayPath: string,
  mime: string,
  size: number,
  maxSide: number
): Promise<{ data: Buffer; mimeType: string; note: Record<string, unknown> }> {
  const ff = await hasFfmpeg();
  let width: number | null = null;
  let height: number | null = null;
  if (ff) {
    const probe = await probeMedia(absPath);
    width = probe?.width ?? null;
    height = probe?.height ?? null;
  }
  const fitsDims = width === null || height === null || Math.max(width, height) <= maxSide;
  if (PASSTHROUGH_IMAGE.has(mime) && size <= IMAGE_PASSTHROUGH_MAX && fitsDims) {
    return { data: await fs.readFile(absPath), mimeType: mime, note: { path: displayPath, width, height, bytes: size, resized: false } };
  }
  if (!ff) {
    if (PASSTHROUGH_IMAGE.has(mime) && size <= 5 * MB) {
      return { data: await fs.readFile(absPath), mimeType: mime, note: { path: displayPath, bytes: size, resized: false } };
    }
    throw new BridgeError("FILE_TOO_LARGE", `${displayPath} needs resizing/conversion and ffmpeg is not installed.`);
  }
  return withTempDir("aimcp-img-", async (dir) => {
    const keepPng = mime === "image/png" && size <= 8 * MB;
    const out = path.join(dir, keepPng ? "img.png" : "img.jpg");
    await shrinkImage(absPath, out, maxSide).catch(asBridgeError);
    let data = await fs.readFile(out);
    let outMime = keepPng ? "image/png" : "image/jpeg";
    if (data.length > IMAGE_PASSTHROUGH_MAX) {
      const jpg = path.join(dir, "img2.jpg");
      await shrinkImage(absPath, jpg, maxSide, 6).catch(asBridgeError);
      data = await fs.readFile(jpg);
      outMime = "image/jpeg";
    }
    return {
      data,
      mimeType: outMime,
      note: { path: displayPath, originalWidth: width, originalHeight: height, originalBytes: size, bytes: data.length, resized: true, maxSide },
    };
  });
}

// ---------------------------------------------------------------------------------- tools

export function registerMediaTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "read_image",
    {
      description:
        "Look at images. Pass path for one, or paths (up to 8) to compare several in one call. Large or exotic images (" +
        Object.keys(IMAGE_MIME).join(" ") +
        ") are automatically downscaled/converted so the model can accept them.",
      inputSchema: {
        path: z.string().optional().describe("Workspace-relative image path"),
        paths: z.array(z.string()).min(1).max(8).optional().describe("Several images to view together (compare, before/after)"),
        maxDimension: z
          .number()
          .int()
          .min(256)
          .max(4096)
          .optional()
          .describe("Longest side in pixels after downscaling (default 1568; lower it when sending many images)"),
      },
    },
    async ({ path: one, paths, maxDimension }) =>
      runTool(ctx, "read_image", one ?? paths?.join(", "), async () => {
        const list = [...(one ? [one] : []), ...(paths ?? [])];
        if (list.length === 0) throw new BridgeError("INVALID_ARGUMENT", "Pass path or paths.");
        if (list.length > 8) throw new BridgeError("INVALID_ARGUMENT", "At most 8 images per call.");
        const maxSide = maxDimension ?? (list.length > 4 ? 1024 : 1568);
        const blocks: McpContentBlock[] = [];
        const notes: Record<string, unknown>[] = [];
        let total = 0;
        for (const [i, p] of list.entries()) {
          try {
            const { resolved, mime, absPath, size } = await resolveMedia(ctx, p, IMAGE_MIME, "image");
            const img = await loadImageForModel(absPath, resolved.displayPath, mime, size, maxSide);
            if (total + img.data.length > IMAGE_BATCH_BUDGET) {
              notes.push({ path: resolved.displayPath, skipped: "batch size budget reached; request it separately or lower maxDimension" });
              continue;
            }
            total += img.data.length;
            blocks.push({ type: "image", data: img.data.toString("base64"), mimeType: img.mimeType });
            notes.push({ index: i + 1, ...img.note, mimeType: img.mimeType });
          } catch (err) {
            if (list.length === 1) throw err;
            notes.push({ path: p, error: err instanceof Error ? err.message : String(err) });
          }
        }
        if (blocks.length === 0) throw new BridgeError("OPERATION_NOT_SUPPORTED", `No image could be loaded: ${JSON.stringify(notes)}`);
        blocks.push({
          type: "text",
          text:
            list.length === 1
              ? `Image: ${String(notes[0]?.path)} ${JSON.stringify(notes[0])}`
              : `Images in order: ${JSON.stringify(notes)}`,
        });
        return { content: blocks } as McpTextResult;
      })
  );

  server.registerTool(
    "read_audio",
    {
      description:
        "Listen to audio of any length/size. Small files are sent as-is; otherwise the bridge re-encodes to compact mono speech MP3 that fits maxBytes " +
        "(~4 KB/s, so 8 MB ≈ 33 min) and tells you the next window to read. mode='metadata' for stats only; includeWaveform adds a waveform image " +
        "(useful when your client cannot play audio blocks). Also works on the audio track of video files.",
      inputSchema: {
        path: z.string().describe("Workspace-relative audio (or video) file path"),
        mode: z.enum(["audio", "metadata"]).optional().describe("audio (default) or metadata"),
        startSeconds: z.number().nonnegative().optional(),
        durationSeconds: z.number().positive().max(4 * 3600).optional(),
        maxBytes: z.number().int().min(256 * 1024).max(50 * MB).optional().describe("Payload budget (default 8 MB)"),
        includeWaveform: z.boolean().optional().describe("Also return a waveform PNG of the window"),
      },
    },
    async ({ path: filePath, mode = "audio", startSeconds, durationSeconds, maxBytes, includeWaveform }) =>
      runTool(ctx, "read_audio", filePath, async () => {
        const table = { ...AUDIO_MIME, ...VIDEO_MIME };
        const { resolved, mime, absPath, size } = await resolveMedia(ctx, filePath, table, "audio");
        const ff = await hasFfmpeg();
        const probe = ff ? await probeMedia(absPath) : null;
        const budget = maxBytes ?? 8 * MB;
        const base = { path: resolved.displayPath, sourceBytes: size, probe };

        if (mode === "metadata") return { content: [json(base)] };

        const total = probe?.durationSec ?? null;
        const start = startSeconds ?? 0;
        const windowed = startSeconds !== undefined || durationSeconds !== undefined;
        const isAudioFile = mime.startsWith("audio/");

        // Fast path: small audio file, no window → send the original bytes.
        if (!windowed && isAudioFile && size <= budget && !includeWaveform) {
          const data = await fs.readFile(absPath);
          return {
            content: [
              { type: "audio", data: data.toString("base64"), mimeType: mime },
              json({ ...base, mimeType: mime, payloadBytes: data.length, encoded: false }),
            ],
          } as McpTextResult;
        }

        await requireFfmpeg("Encoding/slicing audio");
        if (probe && !probe.hasAudio) throw new BridgeError("OPERATION_NOT_SUPPORTED", `${resolved.displayPath} has no audio track.`);
        const maxDur = (budget / SPEECH_BYTES_PER_SEC) * 0.95;
        const remaining = total !== null ? Math.max(0, total - start) : durationSeconds ?? maxDur;
        const wanted = Math.min(durationSeconds ?? remaining, remaining || maxDur);
        const dur = Math.min(wanted, maxDur);
        const truncated = wanted > dur + 0.5;

        return withTempDir("aimcp-audio-", async (dir) => {
          const out = path.join(dir, "audio.mp3");
          await encodeAudio(absPath, out, { startSec: start, durationSec: dur, kbps: SPEECH_KBPS, sampleRate: SPEECH_RATE }).catch(asBridgeError);
          const data = await fs.readFile(out);
          const blocks: McpContentBlock[] = [{ type: "audio", data: data.toString("base64"), mimeType: "audio/mpeg" }];
          if (includeWaveform) {
            const wav = path.join(dir, "wave.png");
            await renderWaveform(absPath, wav, { startSec: start, durationSec: dur }).catch(asBridgeError);
            blocks.push({ type: "image", data: (await fs.readFile(wav)).toString("base64"), mimeType: "image/png" });
          }
          blocks.push(
            json({
              ...base,
              mimeType: "audio/mpeg",
              encoded: `mono ${SPEECH_RATE / 1000} kHz ${SPEECH_KBPS} kbps`,
              window: { startSeconds: round(start, 1), durationSeconds: round(dur, 1) },
              payloadBytes: data.length,
              truncated,
              next: truncated
                ? { startSeconds: round(start + dur, 1), hint: "Call read_audio again with this startSeconds for the next part." }
                : undefined,
              note: "If you cannot hear the audio block, use includeWaveform or a transcript tool.",
            })
          );
          return { content: blocks } as McpTextResult;
        });
      })
  );

  server.registerTool(
    "read_video",
    {
      description:
        "Watch a video of any size (GB files are fine: ffmpeg seeks, nothing is uploaded whole). Modes: " +
        "'overview' (default) = ONE contact-sheet image of evenly spaced frames, cheapest way to see the whole video; " +
        "'keyframes' = individual larger frames from a time window; " +
        "'clip' = re-encoded small MP4 of a window that fits maxBytes (for clients that accept video files); " +
        "'audio' = the soundtrack as compact speech audio; 'metadata' = stats only. " +
        "Start with overview, then zoom into interesting windows using startSeconds/durationSeconds from the returned plan.",
      inputSchema: {
        path: z.string().describe("Workspace-relative video file path"),
        mode: z.enum(["overview", "keyframes", "clip", "audio", "metadata", "blob"]).optional().describe("Default overview. 'blob' = alias of clip"),
        startSeconds: z.number().nonnegative().optional().describe("Window start (default 0)"),
        durationSeconds: z.number().positive().max(4 * 3600).optional().describe("Window length (default: to the end)"),
        maxFrames: z.number().int().min(1).max(16).optional().describe("Frames to sample (overview default 9, keyframes default 5)"),
        frameMaxSide: z.number().int().min(160).max(1920).optional().describe("Longest side of each frame (keyframes default 768, overview tiles 480)"),
        includeAudio: z.boolean().optional().describe("keyframes/clip: also include the window's audio"),
        maxBytes: z.number().int().min(512 * 1024).max(100 * MB).optional().describe("clip/audio payload budget (clip default 20 MB, max 100 MB)"),
      },
    },
    async (args) =>
      runTool(ctx, "read_video", args.path, async () => {
        const { resolved, mime, absPath, size } = await resolveMedia(ctx, args.path, VIDEO_MIME, "video");
        const mode = args.mode === "blob" ? "clip" : args.mode ?? "overview";
        const ff = await hasFfmpeg();
        const probe = ff ? await probeMedia(absPath) : null;
        const base = { path: resolved.displayPath, sourceBytes: size, probe };
        if (mode === "metadata") {
          return { content: [json({ ...base, sizeBytes: size, mimeType: mime, plan: planFor(probe) })] };
        }

        // Small file passthrough for clip mode without a window (lossless, no ffmpeg needed).
        const budget = args.maxBytes ?? 20 * MB;
        const windowed = args.startSeconds !== undefined || args.durationSeconds !== undefined;
        if (mode === "clip" && !windowed && size <= budget && mime === "video/mp4") {
          const data = await fs.readFile(absPath);
          return {
            content: [
              { type: "resource", resource: { uri: pathToFileURL(absPath).href, mimeType: mime, blob: data.toString("base64") } },
              json({ ...base, mode: "clip", mimeType: mime, bytes: data.length, encoded: false }),
            ],
          } as McpTextResult;
        }

        await requireFfmpeg(`read_video mode='${mode}'`);
        if (probe && !probe.hasVideo && mode !== "audio") {
          throw new BridgeError("OPERATION_NOT_SUPPORTED", `${resolved.displayPath} has no video stream.`);
        }
        const total = probe?.durationSec ?? Math.max(1, (args.startSeconds ?? 0) + (args.durationSeconds ?? 5));
        const start = Math.min(args.startSeconds ?? 0, Math.max(0, total - 0.05));
        const end = Math.min(total, args.durationSeconds !== undefined ? start + args.durationSeconds : total);
        const span = Math.max(0.05, end - start);

        if (mode === "audio") {
          throw new BridgeError("INVALID_ARGUMENT", "Use read_audio with this video path (it reads the audio track of videos).");
        }

        if (mode === "clip") {
          return withTempDir("aimcp-clip-", async (dir) => {
            const out = path.join(dir, "clip.mp4");
            const settings = await encodeClip(absPath, out, {
              startSec: start,
              durationSec: span,
              maxBytes: budget,
              maxSide: args.frameMaxSide ?? 854,
              withAudio: Boolean(args.includeAudio ?? probe?.hasAudio),
            }).catch(asBridgeError);
            const data = await fs.readFile(out);
            if (data.length > budget * 1.05) {
              throw new BridgeError("FILE_TOO_LARGE", `Encoded clip is ${data.length} bytes, over the ${budget} budget. Use a shorter window.`);
            }
            return {
              content: [
                { type: "resource", resource: { uri: pathToFileURL(absPath).href, mimeType: "video/mp4", blob: data.toString("base64") } },
                json({
                  ...base,
                  mode: "clip",
                  mimeType: "video/mp4",
                  window: { startSeconds: round(start, 1), durationSeconds: round(span, 1) },
                  bytes: data.length,
                  encoded: settings,
                  note: "Most chat UIs cannot watch video blocks from tools; if so use overview/keyframes instead.",
                }),
              ],
            } as McpTextResult;
          });
        }

        const isOverview = mode === "overview";
        const count = Math.min(args.maxFrames ?? (isOverview ? 9 : 5), 16);
        const side = args.frameMaxSide ?? (isOverview ? 480 : 768);
        const stamps = Array.from({ length: count }, (_, i) => round(start + span * (count === 1 ? 0.5 : (i + 0.5) / count), 2));

        return withTempDir("aimcp-frames-", async (dir) => {
          const got: number[] = [];
          const files: string[] = [];
          for (const t of stamps) {
            const f = path.join(dir, `frame_${String(got.length).padStart(3, "0")}.jpg`);
            if (await extractFrame(absPath, t, f, side).catch(asBridgeError)) {
              got.push(t);
              files.push(f);
            }
          }
          if (got.length === 0) {
            throw new BridgeError("OPERATION_NOT_SUPPORTED", `Could not decode frames from ${resolved.displayPath}.`);
          }
          const blocks: McpContentBlock[] = [];
          if (isOverview && got.length > 1) {
            const sheet = path.join(dir, "sheet.jpg");
            const columns = got.length <= 4 ? 2 : got.length <= 9 ? 3 : 4;
            await tileFrames(dir, got.length, columns, sheet).catch(asBridgeError);
            blocks.push({ type: "image", data: (await fs.readFile(sheet)).toString("base64"), mimeType: "image/jpeg" });
            blocks.push(
              json({
                ...base,
                mode: "overview",
                layout: `${columns} columns, read left-to-right, top-to-bottom`,
                frameTimestampsSec: got,
                plan: planFor(probe, start, end),
              })
            );
            return { content: blocks } as McpTextResult;
          }

          let bytes = 0;
          const used: number[] = [];
          for (const [i, f] of files.entries()) {
            const data = await fs.readFile(f);
            if (bytes + data.length > 12 * MB) break;
            bytes += data.length;
            used.push(got[i]!);
            blocks.push({ type: "image", data: data.toString("base64"), mimeType: "image/jpeg" });
          }
          let audioIncluded = false;
          if (args.includeAudio && probe?.hasAudio !== false) {
            const a = path.join(dir, "a.mp3");
            const dur = Math.min(span, ((args.maxBytes ?? 8 * MB) / SPEECH_BYTES_PER_SEC) * 0.95);
            const ok = await encodeAudio(absPath, a, { startSec: start, durationSec: dur, kbps: SPEECH_KBPS, sampleRate: SPEECH_RATE })
              .then(() => true)
              .catch(() => false);
            if (ok) {
              blocks.push({ type: "audio", data: (await fs.readFile(a)).toString("base64"), mimeType: "audio/mpeg" });
              audioIncluded = true;
            }
          }
          blocks.push(
            json({
              ...base,
              sizeBytes: size,
              mode: "keyframes",
              framesReturned: used.length,
              frameTimestampsSec: used,
              audioIncluded,
              plan: planFor(probe, start, end),
            })
          );
          return { content: blocks } as McpTextResult;
        });
      })
  );
}

function planFor(probe: MediaProbe | null, start = 0, end?: number): Record<string, unknown> | undefined {
  const total = probe?.durationSec;
  if (!total) return undefined;
  const to = end ?? total;
  const span = to - start;
  const size = span > 600 ? 120 : span > 120 ? 30 : span > 30 ? 10 : Math.max(2, span / 3);
  return {
    durationSec: total,
    zoomWindows: windows(start, to, size),
    tip: "read_video({mode:'keyframes', startSeconds, durationSeconds}) to zoom in; read_audio(path, {startSeconds, durationSeconds}) for sound.",
  };
}
