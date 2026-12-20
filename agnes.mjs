#!/usr/bin/env node
/**
 * agnes.mjs — tạo clip AI bằng Agnes Video 2.5 Flash rồi ghép thành video dọc 60s.
 *
 *   node agnes.mjs make   --key agnes_xxx        # tạo + tải các clip còn thiếu
 *   node agnes.mjs make   --dry-run              # chỉ in prompt, không gọi API
 *   node agnes.mjs concat --burn-captions        # ghép clip + chèn phụ đề tiếng Việt
 *   node agnes.mjs all    --key agnes_xxx        # make + concat (mặc định)
 *
 * Key cũng có thể đặt qua biến môi trường AGNES_API_KEY.
 * Cần Node 18+ (dùng fetch) và ffmpeg/ffprobe trong PATH (hoặc FFMPEG_PATH / FFPROBE_PATH).
 */
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import process from "node:process";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = "https://apihub.agnes-ai.com";
const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";

// ---------- CLI ----------
const argv = process.argv.slice(2);
const cmd = argv[0] && !argv[0].startsWith("-") ? argv[0] : "all";

function flag(name) {
  return argv.includes(`--${name}`);
}
function opt(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = argv[i + 1];
  return v && !v.startsWith("--") ? v : fallback;
}

const log = (msg) => console.log(`[${new Date().toLocaleTimeString("vi-VN", { hour12: false })}] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- process helpers ----------
function run(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], ...opts });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => {
      if (code === 0) resolve({ out, err });
      else reject(new Error(`${bin} exit ${code}\n${err.slice(-1200)}`));
    });
  });
}

async function probe(file) {
  const { out } = await run(FFPROBE, [
    "-v", "error",
    "-show_entries", "format=duration:stream=codec_type",
    "-of", "json",
    file
  ]);
  const j = JSON.parse(out);
  return {
    dur: Number(j.format?.duration) || 0,
    hasAudio: (j.streams || []).some((s) => s.codec_type === "audio")
  };
}

// ---------- Agnes API ----------
function apiKey() {
  const key = opt("key", process.env.AGNES_API_KEY || "");
  if (!key) {
    console.error(
      "Thiếu API key.\n" +
      "  Lấy key free tại https://platform.agnes-ai.com → mục API Key → Create.\n" +
      "  Rồi chạy: node agnes.mjs make --key agnes_xxx\n" +
      "  (hoặc đặt biến môi trường AGNES_API_KEY)"
    );
    process.exit(2);
  }
  return key;
}

async function createJob(key, scene, cfg) {
  const body = {
    model: cfg.model || "agnes-video-2.5-flash",
    prompt: scene.prompt,
    seconds: String(scene.seconds),
    mode: "text",
    size: cfg.size || "720P",
    aspect_ratio: cfg.aspectRatio || "9:16"
  };
  const res = await fetch(`${BASE}/v1/videos`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST /v1/videos ${res.status}: ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

async function pollJob(key, videoId, cfg, timeoutMs) {
  const model = cfg.model || "agnes-video-2.5-flash";
  const url = `${BASE}/agnesapi?video_id=${encodeURIComponent(videoId)}&model_name=${encodeURIComponent(model)}`;
  const started = Date.now();
  let lastPct = -1;
  while (Date.now() - started < timeoutMs) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${key}` } });
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 429) {
        await sleep(10000);
        continue;
      }
      throw new Error(`GET /agnesapi ${res.status}: ${text.slice(0, 300)}`);
    }
    const j = JSON.parse(text);
    const pct = Number(j.progress) || 0;
    if (pct !== lastPct) {
      log(`  render ${pct}% (${j.status})`);
      lastPct = pct;
    }
    if (j.status === "completed") {
      if (!j.url) throw new Error("completed nhưng không có url");
      return j.url;
    }
    if (j.status === "failed") {
      throw new Error(`render failed: ${JSON.stringify(j.error || j).slice(0, 400)}`);
    }
    await sleep(5000);
  }
  throw new Error(`timeout sau ${Math.round(timeoutMs / 1000)}s`);
}

async function download(url, file) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 10000) throw new Error(`file tải về quá nhỏ (${buf.length} bytes)`);
  await fs.writeFile(file, buf);
  return buf.length;
}

// ---------- make ----------
async function make({ key, scenes, clipsDir, only, force, dryRun, cfg }) {
  await fs.mkdir(clipsDir, { recursive: true });
  let lastCreate = 0;

  for (const s of scenes) {
    if (only.length && !only.includes(s.id)) continue;
    const file = path.join(clipsDir, `scene_${String(s.id).padStart(2, "0")}.mp4`);

    if (existsSync(file) && !force) {
      log(`scene ${s.id}: đã có, bỏ qua (dùng --force để làm lại)`);
      continue;
    }
    if (dryRun) {
      log(`scene ${s.id} · ${s.seconds}s · "${s.caption}"`);
      log(`  prompt: ${s.prompt.slice(0, 120)}...`);
      continue;
    }

    if (lastCreate) {
      const wait = 62000 - (Date.now() - lastCreate);
      if (wait > 0) {
        log(`chờ ${Math.ceil(wait / 1000)}s (giới hạn 1 video/phút của bản free)`);
        await sleep(wait);
      }
    }

    let job;
    for (let attempt = 1; ; attempt++) {
      try {
        job = await createJob(key, s, cfg);
        break;
      } catch (e) {
        if (attempt >= 3) throw e;
        log(`scene ${s.id}: tạo job lỗi (${e.message}) — thử lại sau 65s`);
        await sleep(65000);
      }
    }
    lastCreate = Date.now();

    const videoId = job.video_id || job.id;
    if (!videoId) throw new Error(`không thấy video_id trong response: ${JSON.stringify(job).slice(0, 300)}`);
    log(`scene ${s.id}: job ${videoId} — đang render...`);

    const url = await pollJob(key, videoId, cfg, 20 * 60 * 1000);
    const bytes = await download(url, file);
    log(`scene ${s.id}: xong → ${path.basename(file)} (${(bytes / 1048576).toFixed(1)} MB)`);
  }
}

// ---------- captions (ASS) ----------
function assTime(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${h}:${String(m).padStart(2, "0")}:${s.toFixed(2).padStart(5, "0")}`;
}

async function writeAss(file, scenes, durations, font) {
  const head = [
    "[Script Info]",
    "ScriptType: v4.00+",
    "PlayResX: 720",
    "PlayResY: 1280",
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Cap,${font},44,&H00FFFFFF,&H000000FF,&H00141414,&H80000000,0,0,0,0,100,100,0,0,1,3,1,2,36,36,110,1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"
  ];

  let t = 0;
  const events = [];
  scenes.forEach((s, i) => {
    const dur = durations[i] || s.seconds;
    const start = t + 0.3;
    const end = Math.max(start + 1.2, t + dur - 0.3);
    const text = String(s.caption || "").replace(/\r?\n/g, "\\N");
    events.push(`Dialogue: 0,${assTime(start)},${assTime(end)},Cap,,0,0,0,,${text}`);
    t += dur;
  });

  await fs.writeFile(file, [...head, ...events, ""].join("\n"), "utf8");
  return t;
}

// ---------- concat ----------
async function concat({ scenes, clipsDir, outFile, outDir, burnCaptions, font }) {
  await fs.mkdir(outDir, { recursive: true });

  const files = [];
  const durs = [];
  for (const s of scenes) {
    const f = path.join(clipsDir, `scene_${String(s.id).padStart(2, "0")}.mp4`);
    if (!existsSync(f)) throw new Error(`thiếu clip: ${f}\nChạy "node agnes.mjs make" trước.`);
    const info = await probe(f);
    if (!info.dur) throw new Error(`không đọc được thời lượng: ${f}`);
    files.push(f);
    durs.push(info.dur);
  }

  const args = [];
  const chains = [];
  const segs = [];
  let idx = 0;

  for (let i = 0; i < files.length; i++) {
    const info = await probe(files[i]);
    args.push("-i", files[i]);
    const v = idx;
    let a;
    if (info.hasAudio) {
      a = idx; // audio nằm cùng input với video
      idx += 1;
    } else {
      idx += 1;
      args.push("-f", "lavfi", "-t", info.dur.toFixed(3), "-i", "anullsrc=r=48000:cl=stereo");
      a = idx;
      idx += 1;
    }
    chains.push(
      `[${v}:v]scale=720:1280:force_original_aspect_ratio=decrease,` +
      `pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24,format=yuv420p[v${i}]`
    );
    chains.push(
      `[${a}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
      `apad,atrim=0:${info.dur.toFixed(3)}[a${i}]`
    );
    segs.push(`[v${i}][a${i}]`);
  }

  chains.push(`${segs.join("")}concat=n=${files.length}:v=1:a=1[vcat][aout]`);

  let vmap = "[vcat]";
  if (burnCaptions) {
    const assName = "captions.ass";
    const total = await writeAss(path.join(outDir, assName), scenes, durs, font);
    log(`phụ đề: ${assName} (${scenes.length} dòng, ~${total.toFixed(1)}s)`);
    chains.push(`[vcat]ass=${assName}[vout]`);
    vmap = "[vout]";
  }

  args.push(
    "-filter_complex", chains.join(";"),
    "-map", vmap, "-map", "[aout]",
    "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p", "-r", "24",
    "-c:a", "aac", "-b:a", "160k",
    "-movflags", "+faststart", "-y", outFile
  );

  log(`ghép ${files.length} clip → ${outFile}`);
  await run(FFMPEG, args, { cwd: outDir });

  const info = await probe(outFile);
  log(`xong: ${path.basename(outFile)} · ${info.dur.toFixed(2)}s · audio=${info.hasAudio ? "có" : "không"}`);
  return info;
}

// ---------- main ----------
const scenesFile = path.resolve(opt("scenes", path.join(HERE, "scenes.json")));
const cfg = JSON.parse(await fs.readFile(scenesFile, "utf8"));
const scenes = cfg.scenes || [];
if (!scenes.length) {
  console.error(`Không có scene nào trong ${scenesFile}`);
  process.exit(1);
}

const outDir = path.resolve(opt("out-dir", path.join(HERE, "out")));
const clipsDir = path.resolve(opt("clips-dir", path.join(outDir, "clips")));
const outFile = path.resolve(opt("out-file", path.join(outDir, "roblox_horror_60s.mp4")));
const only = String(opt("only", "")).split(",").map((x) => Number(x.trim())).filter(Boolean);
const dryRun = flag("dry-run");
const force = flag("force");
const burnCaptions = flag("burn-captions");
const font = opt("font", "Segoe UI");

const totalSec = scenes.reduce((a, s) => a + Number(s.seconds || 0), 0);
log(`kịch bản: ${scenes.length} scene · ${totalSec}s · model ${cfg.model || "agnes-video-2.5-flash"} · ${cfg.size || "720P"} ${cfg.aspectRatio || "9:16"}`);

if (cmd === "make" || cmd === "all") {
  await make({ key: dryRun ? "" : apiKey(), scenes, clipsDir, only, force, dryRun, cfg });
}
if (cmd === "concat" || cmd === "all") {
  await concat({ scenes, clipsDir, outFile, outDir, burnCaptions, font });
}
if (!["make", "concat", "all"].includes(cmd)) {
  console.error(`Lệnh không hợp lệ: ${cmd}\nDùng: make | concat | all`);
  process.exit(1);
}
