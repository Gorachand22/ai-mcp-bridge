import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Thin, dependency-free wrappers around ffmpeg/ffprobe. ffmpeg seeks inside files instead of
 * loading them, so media of any size (GBs) can be probed, sliced and shrunk to a payload a
 * chat model can actually accept.
 */

export interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
  missing?: boolean;
  timedOut?: boolean;
}

export function runProc(cmd: string, args: string[], timeoutMs = 30_000): Promise<ProcResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, env: process.env });
    } catch (err) {
      resolve({ code: null, stdout: "", stderr: String(err), missing: true });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (r: ProcResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish({ code: null, stdout, stderr: `${stderr}\nTimed out after ${timeoutMs}ms.`, timedOut: true });
    }, timeoutMs);
    child.stdout?.on("data", (d) => {
      if (stdout.length < 4_000_000) stdout += String(d);
    });
    child.stderr?.on("data", (d) => {
      if (stderr.length < 200_000) stderr += String(d);
    });
    child.on("error", (err: NodeJS.ErrnoException) =>
      finish({ code: null, stdout, stderr: err.message, missing: err.code === "ENOENT" })
    );
    child.on("close", (code) => finish({ code, stdout, stderr }));
  });
}

let ffmpegAvailable: boolean | undefined;

export async function hasFfmpeg(): Promise<boolean> {
  if (ffmpegAvailable === undefined) {
    const [a, b] = await Promise.all([runProc("ffmpeg", ["-version"], 8000), runProc("ffprobe", ["-version"], 8000)]);
    ffmpegAvailable = a.code === 0 && b.code === 0;
  }
  return ffmpegAvailable;
}

export interface MediaProbe {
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

export async function probeMedia(absPath: string): Promise<MediaProbe | null> {
  const res = await runProc("ffprobe", ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", absPath], 15_000);
  if (res.code !== 0 || !res.stdout.trim()) return null;
  try {
    const parsed = JSON.parse(res.stdout) as {
      format?: { duration?: string; bit_rate?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
        avg_frame_rate?: string;
        r_frame_rate?: string;
        sample_rate?: string;
        channels?: number;
        disposition?: { attached_pic?: number };
      }>;
    };
    const streams = parsed.streams ?? [];
    const v = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
    const a = streams.find((s) => s.codec_type === "audio");
    const rate = v?.avg_frame_rate && v.avg_frame_rate !== "0/0" ? v.avg_frame_rate : v?.r_frame_rate;
    let fps: number | null = null;
    if (rate?.includes("/")) {
      const [n, d] = rate.split("/").map(Number);
      if (n! > 0 && d! > 0) fps = Math.round((n! / d!) * 100) / 100;
    }
    const num = (x: unknown) => (Number.isFinite(Number(x)) && x !== undefined && x !== "" ? Number(x) : null);
    const duration = num(parsed.format?.duration);
    return {
      durationSec: duration === null ? null : Math.round(duration * 1000) / 1000,
      width: v?.width ?? null,
      height: v?.height ?? null,
      fps,
      videoCodec: v?.codec_name ?? null,
      audioCodec: a?.codec_name ?? null,
      sampleRate: num(a?.sample_rate),
      channels: a?.channels ?? null,
      bitRate: num(parsed.format?.bit_rate),
      hasAudio: Boolean(a),
      hasVideo: Boolean(v),
    };
  } catch {
    return null;
  }
}

/** Creates a temp dir, runs `fn`, always cleans up. */
export async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

const BASE = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];

function failure(what: string, r: ProcResult): Error {
  if (r.missing) return new Error("ffmpeg/ffprobe not found on PATH. Install ffmpeg to enable media processing.");
  return new Error(`ffmpeg failed (${what}): ${r.stderr.trim().split("\n").slice(-3).join(" ") || `exit ${r.code}`}`);
}

/** Extracts one frame at `atSec`, scaled so its longest side is at most `maxSide`, as JPEG. */
export async function extractFrame(absPath: string, atSec: number, outFile: string, maxSide: number): Promise<boolean> {
  const scale = `scale='if(gt(iw,ih),min(${maxSide},iw),-2)':'if(gt(iw,ih),-2,min(${maxSide},ih))'`;
  const r = await runProc(
    "ffmpeg",
    [...BASE, "-ss", atSec.toFixed(3), "-i", absPath, "-frames:v", "1", "-vf", scale, "-q:v", "4", outFile],
    30_000
  );
  if (r.missing) throw failure("frame", r);
  if (r.code !== 0) return false;
  return (await fs.stat(outFile).catch(() => null))?.size ? true : false;
}

/** Tiles already-extracted frames (frame_000.jpg ...) into one contact-sheet JPEG. */
export async function tileFrames(dir: string, count: number, columns: number, outFile: string): Promise<void> {
  const rows = Math.ceil(count / columns);
  const r = await runProc(
    "ffmpeg",
    [
      ...BASE,
      "-framerate",
      "1",
      "-i",
      path.join(dir, "frame_%03d.jpg"),
      "-frames:v",
      "1",
      "-vf",
      `tile=${columns}x${rows}:padding=4:margin=4:color=black`,
      "-q:v",
      "4",
      outFile,
    ],
    60_000
  );
  if (r.code !== 0) throw failure("contact sheet", r);
}

/** Re-encodes an image so its longest side is <= maxSide (JPEG, or PNG when keepPng). */
export async function shrinkImage(absPath: string, outFile: string, maxSide: number, quality = 4): Promise<void> {
  const scale = `scale='if(gt(iw,ih),min(${maxSide},iw),-2)':'if(gt(iw,ih),-2,min(${maxSide},ih))'`;
  const args = [...BASE, "-i", absPath, "-frames:v", "1", "-vf", scale];
  if (outFile.endsWith(".jpg")) args.push("-q:v", String(quality));
  args.push(outFile);
  const r = await runProc("ffmpeg", args, 60_000);
  if (r.code !== 0) throw failure("image resize", r);
}

/** Encodes an audio window to compact mono MP3 sized for speech understanding. */
export async function encodeAudio(
  absPath: string,
  outFile: string,
  opts: { startSec?: number; durationSec?: number; kbps: number; sampleRate: number }
): Promise<void> {
  const args = [...BASE];
  if (opts.startSec) args.push("-ss", opts.startSec.toFixed(3));
  args.push("-i", absPath);
  if (opts.durationSec) args.push("-t", opts.durationSec.toFixed(3));
  args.push("-vn", "-ac", "1", "-ar", String(opts.sampleRate), "-c:a", "libmp3lame", "-b:a", `${opts.kbps}k`, outFile);
  const r = await runProc("ffmpeg", args, 10 * 60_000);
  if (r.code !== 0) throw failure("audio encode", r);
}

/** Renders a waveform PNG so models that cannot hear audio blocks can still "see" the audio. */
export async function renderWaveform(absPath: string, outFile: string, opts: { startSec?: number; durationSec?: number }): Promise<void> {
  const args = [...BASE];
  if (opts.startSec) args.push("-ss", opts.startSec.toFixed(3));
  args.push("-i", absPath);
  if (opts.durationSec) args.push("-t", opts.durationSec.toFixed(3));
  args.push("-filter_complex", "aformat=channel_layouts=mono,showwavespic=s=1200x240:colors=0x3b82f6", "-frames:v", "1", outFile);
  const r = await runProc("ffmpeg", args, 5 * 60_000);
  if (r.code !== 0) throw failure("waveform", r);
}

/**
 * Transcodes a video window to a small H.264/AAC MP4 that fits `maxBytes`, by picking the
 * bitrate from the window duration. Returns the chosen settings.
 */
export async function encodeClip(
  absPath: string,
  outFile: string,
  opts: { startSec: number; durationSec: number; maxBytes: number; maxSide: number; withAudio: boolean }
): Promise<{ videoKbps: number; audioKbps: number }> {
  const audioKbps = opts.withAudio ? 48 : 0;
  const totalKbps = Math.floor(((opts.maxBytes * 8) / opts.durationSec / 1000) * 0.88);
  const videoKbps = Math.max(0, totalKbps - audioKbps);
  if (videoKbps < 120) {
    throw new Error(
      `A ${Math.round(opts.durationSec)}s clip cannot fit in ${Math.round(opts.maxBytes / 1048576)} MB at watchable quality. Use a shorter durationSeconds or a larger maxBytes.`
    );
  }
  const scale = `scale='if(gt(iw,ih),min(${opts.maxSide},iw),-2)':'if(gt(iw,ih),-2,min(${opts.maxSide},ih))'`;
  const args = [
    ...BASE,
    "-ss",
    opts.startSec.toFixed(3),
    "-i",
    absPath,
    "-t",
    opts.durationSec.toFixed(3),
    "-vf",
    scale,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-b:v",
    `${videoKbps}k`,
    "-maxrate",
    `${Math.round(videoKbps * 1.3)}k`,
    "-bufsize",
    `${videoKbps * 2}k`,
    "-pix_fmt",
    "yuv420p",
  ];
  if (opts.withAudio) args.push("-c:a", "aac", "-ac", "1", "-b:a", `${audioKbps}k`);
  else args.push("-an");
  args.push("-movflags", "+faststart", outFile);
  const r = await runProc("ffmpeg", args, 15 * 60_000);
  if (r.code !== 0) throw failure("clip encode", r);
  return { videoKbps, audioKbps };
}
