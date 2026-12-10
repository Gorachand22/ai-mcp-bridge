import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError } from "../core/errors.js";
import type { McpContentBlock } from "./response.js";
import type { ToolHandlersContext } from "./toolRuntime.js";
import { runTool, validateAuthorizedRead } from "./toolRuntime.js";

const AUDIO_MIME_MAP: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".opus": "audio/opus",
  ".webm": "audio/webm",
};

const VIDEO_MIME_MAP: Record<string, string> = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".m4v": "video/x-m4v",
};

const DEFAULT_AUDIO_MAX_BYTES = 8 * 1024 * 1024;
const HARD_AUDIO_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_VIDEO_BLOB_MAX_BYTES = 10 * 1024 * 1024;
const HARD_VIDEO_BLOB_MAX_BYTES = 16 * 1024 * 1024;
const MAX_KEYFRAME_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_MEDIA_SOURCE_BYTES = 512 * 1024 * 1024;

export interface MediaProbeSummary {
  durationSec: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  sampleRate: number | null;
  channels: number | null;
  bitRate: number | null;
  hasAudio: boolean;
  hasVideo: boolean;
}

function runMediaProcess(cmd: string, args: string[], timeoutMs = 20_000): Promise<{ code: number | null; stdout: string; stderr: string; missing?: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      windowsHide: true,
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve({ code: null, stdout, stderr: `${stderr}\nProcess timed out after ${timeoutMs}ms.` });
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      resolve({ code: null, stdout, stderr: err.message, missing });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function probeMedia(absPath: string): Promise<MediaProbeSummary | null> {
  const res = await runMediaProcess(
    "ffprobe",
    ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", absPath],
    8000
  );
  if (res.missing || res.code !== 0 || !res.stdout.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(res.stdout) as {
      format?: { duration?: string; bit_rate?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
        r_frame_rate?: string;
        sample_rate?: string;
        channels?: number;
      }>;
    };
    const streams = parsed.streams ?? [];
    const vStream = streams.find((s) => s.codec_type === "video");
    const aStream = streams.find((s) => s.codec_type === "audio");

    let fps: number | null = null;
    if (vStream?.r_frame_rate && vStream.r_frame_rate.includes("/")) {
      const [num, den] = vStream.r_frame_rate.split("/").map(Number);
      if (num > 0 && den > 0) {
        fps = Math.round((num / den) * 100) / 100;
      }
    }

    const durationRaw = Number(parsed.format?.duration);
    const bitRateRaw = Number(parsed.format?.bit_rate);
    const sampleRateRaw = Number(aStream?.sample_rate);

    return {
      durationSec: Number.isFinite(durationRaw) ? Math.round(durationRaw * 1000) / 1000 : null,
      width: typeof vStream?.width === "number" ? vStream.width : null,
      height: typeof vStream?.height === "number" ? vStream.height : null,
      fps,
      videoCodec: vStream?.codec_name ?? null,
      audioCodec: aStream?.codec_name ?? null,
      sampleRate: Number.isFinite(sampleRateRaw) ? sampleRateRaw : null,
      channels: typeof aStream?.channels === "number" ? aStream.channels : null,
      bitRate: Number.isFinite(bitRateRaw) ? bitRateRaw : null,
      hasAudio: Boolean(aStream),
      hasVideo: Boolean(vStream),
    };
  } catch {
    return null;
  }
}

export function registerMediaTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "read_audio",
    {
      description:
        "Read an audio file (.mp3, .wav, .ogg, .flac, .m4a, .aac, .opus, .webm) as an MCP audio content block plus metadata. Supports bounded time slicing (startSeconds/durationSeconds) when ffmpeg is available.",
      inputSchema: {
        path: z.string().describe("Workspace-relative audio file path"),
        startSeconds: z.number().nonnegative().optional().describe("Optional start offset in seconds (uses ffmpeg to extract clip)"),
        durationSeconds: z.number().positive().max(300).optional().describe("Optional clip duration in seconds"),
        maxBytes: z.number().int().positive().max(HARD_AUDIO_MAX_BYTES).optional().describe("Max payload bytes (default 8MB)"),
      },
    },
    async ({ path: filePath, startSeconds, durationSeconds, maxBytes }) =>
      runTool(ctx, "read_audio", filePath, async () => {
        const resolved = await validateAuthorizedRead(ctx, filePath, MAX_MEDIA_SOURCE_BYTES);
        const ext = path.extname(resolved.displayPath).toLowerCase();
        const rawMime = AUDIO_MIME_MAP[ext];
        if (!rawMime) {
          throw new BridgeError(
            "OPERATION_NOT_SUPPORTED",
            `Unsupported audio extension '${ext}' for ${resolved.displayPath}. Supported: ${Object.keys(AUDIO_MIME_MAP).join(", ")}`
          );
        }

        const capBytes = Math.min(maxBytes ?? DEFAULT_AUDIO_MAX_BYTES, HARD_AUDIO_MAX_BYTES);
        const absPath = await resolved.fs.resolveRelativePath(resolved.relativePath);
        const probe = await probeMedia(absPath);

        if (startSeconds !== undefined || durationSeconds !== undefined) {
          const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "aimcp-audio-"));
          try {
            const outClip = path.join(tempDir, "clip.mp3");
            const ffArgs = ["-hide_banner", "-loglevel", "error", "-y"];
            if (startSeconds !== undefined) {
              ffArgs.push("-ss", String(startSeconds));
            }
            ffArgs.push("-i", absPath);
            if (durationSeconds !== undefined) {
              ffArgs.push("-t", String(durationSeconds));
            }
            ffArgs.push("-vn", "-c:a", "libmp3lame", "-b:a", "96k", outClip);
            const ffRes = await runMediaProcess("ffmpeg", ffArgs, 30_000);
            if (ffRes.missing) {
              throw new BridgeError("OPERATION_NOT_SUPPORTED", "ffmpeg is required for audio time-slicing but was not found on PATH.");
            }
            if (ffRes.code !== 0) {
              throw new BridgeError("OPERATION_NOT_SUPPORTED", `ffmpeg failed extracting audio clip: ${ffRes.stderr.trim() || `exit ${ffRes.code}`}`);
            }
            const buf = await fs.readFile(outClip);
            if (buf.length > capBytes) {
              throw new BridgeError("FILE_TOO_LARGE", `Extracted audio clip is ${buf.length} bytes, exceeding ${capBytes} bytes limit. Pass a shorter durationSeconds.`);
            }
            return {
              content: [
                { type: "audio", data: buf.toString("base64"), mimeType: "audio/mpeg" },
                {
                  type: "text",
                  text: JSON.stringify({
                    path: resolved.displayPath,
                    mimeType: "audio/mpeg",
                    audioBlockAttached: true,
                    sliced: true,
                    startSeconds: startSeconds ?? 0,
                    durationSeconds: durationSeconds ?? null,
                    payloadBytes: buf.length,
                    probe,
                  }),
                },
              ],
            };
          } finally {
            await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
          }
        }

        const stat = await fs.stat(absPath);
        if (stat.size > capBytes) {
          throw new BridgeError(
            "FILE_TOO_LARGE",
            `Audio file '${resolved.displayPath}' is ${stat.size} bytes (exceeds ${capBytes} byte limit${probe?.durationSec ? `, duration ${probe.durationSec}s` : ""}). Pass startSeconds & durationSeconds to read a bounded segment.`
          );
        }

        const buf = await fs.readFile(absPath);
        return {
          content: [
            { type: "audio", data: buf.toString("base64"), mimeType: rawMime },
            {
              type: "text",
              text: JSON.stringify({
                path: resolved.displayPath,
                mimeType: rawMime,
                audioBlockAttached: true,
                sliced: false,
                payloadBytes: buf.length,
                probe,
              }),
            },
          ],
        };
      })
  );

  server.registerTool(
    "read_video",
    {
      description:
        "Inspect a video file (.mp4, .mov, .webm, .mkv, .avi, .m4v). Default mode='keyframes' extracts evenly spaced JPEG frames (and optional audio) so vision/audio models can inspect video reliably; mode='metadata' returns ffprobe stats; mode='blob' returns embedded binary resource for native-video clients.",
      inputSchema: {
        path: z.string().describe("Workspace-relative video file path"),
        mode: z.enum(["keyframes", "metadata", "blob"]).optional().describe("keyframes (default, universal), metadata, or blob (native video resource)"),
        maxFrames: z.number().int().min(1).max(10).optional().describe("Keyframes to sample in keyframes mode (default 5)"),
        startSeconds: z.number().nonnegative().optional().describe("Optional start offset in seconds"),
        durationSeconds: z.number().positive().max(300).optional().describe("Optional window duration in seconds"),
        includeAudio: z.boolean().optional().describe("Also extract audio track in keyframes mode if present (default false)"),
        maxBytes: z.number().int().positive().max(HARD_VIDEO_BLOB_MAX_BYTES).optional().describe("Max raw payload bytes for blob mode (default 10MB)"),
      },
    },
    async ({ path: filePath, mode = "keyframes", maxFrames = 5, startSeconds, durationSeconds, includeAudio = false, maxBytes }) =>
      runTool(ctx, "read_video", filePath, async () => {
        const resolved = await validateAuthorizedRead(ctx, filePath, MAX_MEDIA_SOURCE_BYTES);
        const ext = path.extname(resolved.displayPath).toLowerCase();
        const rawMime = VIDEO_MIME_MAP[ext];
        if (!rawMime) {
          throw new BridgeError(
            "OPERATION_NOT_SUPPORTED",
            `Unsupported video extension '${ext}' for ${resolved.displayPath}. Supported: ${Object.keys(VIDEO_MIME_MAP).join(", ")}`
          );
        }

        const absPath = await resolved.fs.resolveRelativePath(resolved.relativePath);
        const stat = await fs.stat(absPath);
        const probe = await probeMedia(absPath);

        if (mode === "metadata") {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  path: resolved.displayPath,
                  mimeType: rawMime,
                  sizeBytes: stat.size,
                  probe,
                }),
              },
            ],
          };
        }

        if (mode === "blob") {
          const capBytes = Math.min(maxBytes ?? DEFAULT_VIDEO_BLOB_MAX_BYTES, HARD_VIDEO_BLOB_MAX_BYTES);
          let buf: Buffer;
          let actualMime = rawMime;

          if (startSeconds !== undefined || durationSeconds !== undefined) {
            const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "aimcp-vblob-"));
            try {
              const outClip = path.join(tempDir, "clip.mp4");
              const ffArgs = ["-hide_banner", "-loglevel", "error", "-y"];
              if (startSeconds !== undefined) ffArgs.push("-ss", String(startSeconds));
              ffArgs.push("-i", absPath);
              if (durationSeconds !== undefined) ffArgs.push("-t", String(durationSeconds));
              ffArgs.push("-c", "copy", "-movflags", "+faststart", outClip);
              const ffRes = await runMediaProcess("ffmpeg", ffArgs, 30_000);
              if (ffRes.missing) {
                throw new BridgeError("OPERATION_NOT_SUPPORTED", "ffmpeg is required for video slicing but was not found on PATH.");
              }
              if (ffRes.code !== 0) {
                throw new BridgeError("OPERATION_NOT_SUPPORTED", `ffmpeg failed clipping video: ${ffRes.stderr.trim() || `exit ${ffRes.code}`}`);
              }
              buf = await fs.readFile(outClip);
              actualMime = "video/mp4";
            } finally {
              await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
            }
          } else {
            if (stat.size > capBytes) {
              throw new BridgeError(
                "FILE_TOO_LARGE",
                `Video file '${resolved.displayPath}' is ${stat.size} bytes (exceeds ${capBytes} byte blob limit). Use mode='keyframes' or pass startSeconds & durationSeconds.`
              );
            }
            buf = await fs.readFile(absPath);
          }

          if (buf.length > capBytes) {
            throw new BridgeError(
              "FILE_TOO_LARGE",
              `Clipped video blob is ${buf.length} bytes (exceeds ${capBytes} byte limit). Use mode='keyframes' or shorter durationSeconds.`
            );
          }

          return {
            content: [
              {
                type: "resource",
                resource: {
                  uri: pathToFileURL(absPath).href,
                  mimeType: actualMime,
                  blob: buf.toString("base64"),
                },
              },
              {
                type: "text",
                text: JSON.stringify({
                  path: resolved.displayPath,
                  mode: "blob",
                  mimeType: actualMime,
                  bytes: buf.length,
                  probe,
                }),
              },
            ],
          };
        }

        // Default mode === "keyframes": sample evenly spaced frames + optional audio
        const totalDuration = probe?.durationSec ?? 5;
        const winStart = Math.max(0, startSeconds ?? 0);
        const winEnd = durationSeconds !== undefined
          ? Math.min(totalDuration > 0 ? totalDuration : winStart + durationSeconds, winStart + durationSeconds)
          : Math.max(winStart + 0.1, totalDuration);
        const span = Math.max(0.1, winEnd - winStart);
        const count = Math.max(1, Math.min(maxFrames, 10));

        const timestamps: number[] = [];
        for (let i = 0; i < count; i++) {
          const frac = count === 1 ? 0.5 : (i + 0.5) / count;
          const ts = Math.round((winStart + span * frac) * 100) / 100;
          timestamps.push(ts);
        }

        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "aimcp-vframes-"));
        try {
          const blocks: McpContentBlock[] = [];
          const extractedTimestamps: number[] = [];
          let totalFrameBytes = 0;

          for (let i = 0; i < timestamps.length; i++) {
            const ts = timestamps[i]!;
            const framePath = path.join(tempDir, `frame_${i}.jpg`);
            const ffRes = await runMediaProcess(
              "ffmpeg",
              [
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-ss",
                String(ts),
                "-i",
                absPath,
                "-frames:v",
                "1",
                "-vf",
                "scale=min(768\\,iw):-2",
                "-q:v",
                "4",
                framePath,
              ],
              15_000
            );
            if (ffRes.missing) {
              throw new BridgeError(
                "OPERATION_NOT_SUPPORTED",
                "ffmpeg is required to extract video keyframes in mode='keyframes' (use mode='metadata' or mode='blob' on small files if ffmpeg is unavailable)."
              );
            }
            if (ffRes.code !== 0) {
              continue;
            }
            const frameBuf = await fs.readFile(framePath).catch(() => null);
            if (!frameBuf || frameBuf.length === 0) continue;
            if (totalFrameBytes + frameBuf.length > MAX_KEYFRAME_TOTAL_BYTES) break;

            totalFrameBytes += frameBuf.length;
            extractedTimestamps.push(ts);
            blocks.push({
              type: "image",
              data: frameBuf.toString("base64"),
              mimeType: "image/jpeg",
            });
          }

          if (blocks.length === 0) {
            throw new BridgeError(
              "OPERATION_NOT_SUPPORTED",
              `Could not decode any video frames from '${resolved.displayPath}'. Verify the file is a valid video.`
            );
          }

          let audioIncluded = false;
          if (includeAudio && probe?.hasAudio !== false) {
            const audioClip = path.join(tempDir, "audio.mp3");
            const clipDur = Math.min(durationSeconds ?? span, 60);
            const ffAudio = await runMediaProcess(
              "ffmpeg",
              [
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-ss",
                String(winStart),
                "-i",
                absPath,
                "-t",
                String(clipDur),
                "-vn",
                "-c:a",
                "libmp3lame",
                "-b:a",
                "64k",
                audioClip,
              ],
              20_000
            );
            if (ffAudio.code === 0) {
              const abuf = await fs.readFile(audioClip).catch(() => null);
              if (abuf && abuf.length > 0 && abuf.length <= DEFAULT_AUDIO_MAX_BYTES) {
                blocks.push({
                  type: "audio",
                  data: abuf.toString("base64"),
                  mimeType: "audio/mpeg",
                });
                audioIncluded = true;
              }
            }
          }

          blocks.push({
            type: "text",
            text: JSON.stringify({
              path: resolved.displayPath,
              mode: "keyframes",
              sizeBytes: stat.size,
              framesReturned: extractedTimestamps.length,
              frameTimestampsSec: extractedTimestamps,
              audioIncluded,
              probe,
            }),
          });

          return { content: blocks };
        } finally {
          await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
        }
      })
  );
}
