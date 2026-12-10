import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { startBridge } from "./helpers.js";

const ff = spawnSync("ffmpeg", ["-version"]).status === 0;

function make(cwd: string, args: string[]) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { cwd });
  assert.equal(r.status, 0, String(r.stderr));
}

test("media: big video overview/keyframes/clip, long audio windows, multi-image resize", { skip: !ff && "ffmpeg not installed" }, async () => {
  const b = await startBridge();
  try {
    // ~11 MB, 30 s, 720p video with audio — well above the old 5 MB ceiling.
    make(b.workspace, [
      "-f", "lavfi", "-i", "testsrc2=duration=30:size=1280x720:rate=25",
      "-f", "lavfi", "-i", "sine=frequency=330:duration=30",
      "-c:v", "libx264", "-b:v", "3M", "-c:a", "aac", "-shortest", "big.mp4",
    ]);
    const bigSize = (await fs.stat(path.join(b.workspace, "big.mp4"))).size;
    assert.ok(bigSize > 6 * 1024 * 1024, `fixture should be large (${bigSize})`);

    const overview = await b.call("read_video", { path: "big.mp4" });
    assert.ok(!overview.isError, JSON.stringify(overview));
    const ovImages = overview.content.filter((c) => c.type === "image");
    assert.equal(ovImages.length, 1, "overview is a single contact sheet");
    const ovMeta = JSON.parse(overview.content.at(-1)!.text!);
    assert.equal(ovMeta.frameTimestampsSec.length, 9);
    assert.ok(ovMeta.plan.zoomWindows.length > 0);

    const kf = await b.call("read_video", { path: "big.mp4", mode: "keyframes", startSeconds: 10, durationSeconds: 5, maxFrames: 3, includeAudio: true });
    assert.equal(kf.content.filter((c) => c.type === "image").length, 3);
    assert.equal(kf.content.filter((c) => c.type === "audio").length, 1);
    const kfMeta = JSON.parse(kf.content.at(-1)!.text!);
    assert.ok(kfMeta.frameTimestampsSec.every((t: number) => t >= 10 && t <= 15));

    const clip = await b.call("read_video", { path: "big.mp4", mode: "clip", startSeconds: 5, durationSeconds: 8, maxBytes: 1024 * 1024 });
    assert.ok(!clip.isError, JSON.stringify(clip.content.at(-1)));
    const blob = clip.content[0]!.resource!.blob!;
    assert.ok(Buffer.from(blob, "base64").length <= 1.05 * 1024 * 1024);

    // 3-minute WAV, tiny budget → truncated with a next window.
    make(b.workspace, ["-f", "lavfi", "-i", "sine=frequency=440:duration=180", "-ar", "44100", "long.wav"]);
    const aud = await b.call("read_audio", { path: "long.wav", maxBytes: 256 * 1024, includeWaveform: true });
    assert.ok(!aud.isError, JSON.stringify(aud));
    assert.equal(aud.content[0]!.type, "audio");
    assert.equal(aud.content[1]!.type, "image", "waveform image");
    const audMeta = JSON.parse(aud.content.at(-1)!.text!);
    assert.equal(audMeta.truncated, true);
    assert.ok(audMeta.next.startSeconds > 0);

    // Audio track straight from the video file.
    const vAud = await b.call("read_audio", { path: "big.mp4", startSeconds: 2, durationSeconds: 3 });
    assert.equal(vAud.content[0]!.type, "audio");

    // Multi-image: a 4000x3000 PNG gets downscaled, a BMP gets converted, both in one call.
    make(b.workspace, ["-f", "lavfi", "-i", "testsrc2=size=4000x3000", "-frames:v", "1", "huge.png"]);
    make(b.workspace, ["-f", "lavfi", "-i", "testsrc2=size=320x240", "-frames:v", "1", "small.bmp"]);
    const imgs = await b.call("read_image", { paths: ["huge.png", "small.bmp"] });
    assert.ok(!imgs.isError, JSON.stringify(imgs));
    assert.equal(imgs.content.filter((c) => c.type === "image").length, 2);
    const notes = imgs.content.at(-1)!.text!;
    assert.ok(notes.includes('"resized":true'));
    assert.ok(imgs.content.slice(0, 2).every((c) => c.mimeType !== "image/bmp"));
  } finally {
    await b.close();
  }
});
