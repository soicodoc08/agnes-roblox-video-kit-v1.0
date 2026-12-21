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
 *
 * Resume: mỗi job đã tạo được ghi vào <out-dir>/jobs.json (không chứa API key). Nếu script bị tắt
 * hoặc timeout giữa chừng, chạy lại `make` sẽ poll tiếp job cũ thay vì tạo job mới (không tốn thêm quota).
 */
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import process from "node:process";

const HERE = process.env.AGNES_HOME || path.dirname(fileURLToPath(import.meta.url)); // AGNES_HOME: đặt bởi app.mjs khi chạy dạng .exe
// Ưu tiên biến môi trường, rồi ffmpeg.exe/ffprobe.exe đặt cạnh chương trình, rồi PATH.
const localBin = (n) => { const f = path.join(HERE, process.platform === "win32" ? `${n}.exe` : n); return existsSync(f) ? f : n; };
const FFMPEG = process.env.FFMPEG_PATH || localBin("ffmpeg");
const FFPROBE = process.env.FFPROBE_PATH || localBin("ffprobe");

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

// Chỉ đổi khi test với mock (--base-url) hoặc cần poll nhanh hơn (--poll-ms).
const BASE = String(opt("base-url", process.env.AGNES_BASE_URL || "https://apihub.agnes-ai.com")).replace(/\/+$/, "");
const POLL_MS = Math.max(50, Number(opt("poll-ms", 5000)) || 5000);
const POLL_TIMEOUT_MS = 20 * 60 * 1000;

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
      const err = new Error(`GET /agnesapi ${res.status}: ${text.slice(0, 300)}`);
      err.status = res.status; // 404 = job không còn tồn tại trên Agnes
      throw err;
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
      const err = new Error(`render failed: ${JSON.stringify(j.error || j).slice(0, 400)}`);
      err.renderFailed = true;
      throw err;
    }
    await sleep(POLL_MS);
  }
  const err = new Error(`timeout sau ${Math.round(timeoutMs / 1000)}s — chạy lại lệnh make để poll tiếp job này (không tạo job mới)`);
  err.timeout = true;
  throw err;
}

async function download(url, file) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 10000) throw new Error(`file tải về quá nhỏ (${buf.length} bytes)`);
  await fs.writeFile(file, buf);
  return buf.length;
}

// ---------- jobs.json (resume) ----------
// Chỉ lưu video_id + chữ ký kịch bản của từng scene. KHÔNG lưu API key.
function jobSig(scene, cfg) {
  const parts = [
    cfg.model || "agnes-video-2.5-flash",
    scene.prompt,
    String(scene.seconds),
    cfg.size || "720P",
    cfg.aspectRatio || "9:16"
  ];
  return crypto.createHash("sha1").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

async function loadJobs(file) {
  try {
    const j = JSON.parse(await fs.readFile(file, "utf8"));
    return j && typeof j.jobs === "object" && j.jobs ? j.jobs : {};
  } catch {
    return {};
  }
}

async function saveJobs(file, jobs) {
  if (!Object.keys(jobs).length) {
    await fs.rm(file, { force: true });
    return;
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ jobs }, null, 2), "utf8");
  await fs.rename(tmp, file);
}

// ---------- make ----------
async function make({ key, scenes, clipsDir, jobsFile, only, force, dryRun, cfg }) {
  await fs.mkdir(clipsDir, { recursive: true });
  const jobs = dryRun ? {} : await loadJobs(jobsFile);
  // Giữ đúng khoảng cách 1 video/phút kể cả khi job trước được tạo ở lần chạy trước.
  let lastCreate = Object.values(jobs).reduce((m, j) => Math.max(m, Number(j.createdAt) || 0), 0);

  for (const s of scenes) {
    if (only.length && !only.includes(s.id)) continue;
    const file = path.join(clipsDir, `scene_${String(s.id).padStart(2, "0")}.mp4`);

    if (existsSync(file) && !force) {
      if (jobs[s.id]) {
        delete jobs[s.id]; // clip đã có → job ghi nhớ không còn cần
        await saveJobs(jobsFile, jobs);
      }
      log(`scene ${s.id}: đã có, bỏ qua (dùng --force để làm lại)`);
      continue;
    }
    if (dryRun) {
      log(`scene ${s.id} · ${s.seconds}s · "${[].concat(s.caption || "").join(" / ")}"`);
      log(`  prompt: ${s.prompt.slice(0, 120)}...`);
      continue;
    }

    const sig = jobSig(s, cfg);
    let videoId = null;
    const saved = jobs[s.id];
    if (saved && !force) {
      if (saved.sig === sig) {
        videoId = saved.videoId;
        log(`scene ${s.id}: tiếp tục job ${videoId} đã tạo trước đó (không tốn thêm quota)`);
      } else {
        log(`scene ${s.id}: kịch bản đã đổi so với job cũ ${saved.videoId} — bỏ job cũ, tạo job mới`);
      }
    }

    // Poll tới khi xong. Job chết hẳn (render failed / 404) thì xóa record; còn lại (timeout, lỗi mạng,
    // 5xx) giữ record để lần chạy sau poll tiếp.
    const waitFor = async (id) => {
      try {
        return await pollJob(key, id, cfg, POLL_TIMEOUT_MS);
      } catch (e) {
        if (e.renderFailed || e.status === 404) {
          e.dead = true;
          delete jobs[s.id];
          await saveJobs(jobsFile, jobs);
        }
        throw e;
      }
    };

    let url = null;
    if (videoId) {
      try {
        url = await waitFor(videoId);
      } catch (e) {
        if (!e.dead) throw e;
        log(`scene ${s.id}: job cũ không dùng được (${e.message}) — tạo job mới`);
        videoId = null;
      }
    }

    if (!videoId) {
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

      videoId = job.video_id || job.id;
      if (!videoId) throw new Error(`không thấy video_id trong response: ${JSON.stringify(job).slice(0, 300)}`);
      jobs[s.id] = { videoId, sig, createdAt: lastCreate };
      await saveJobs(jobsFile, jobs); // ghi ngay: có crash/timeout cũng không mất job đã tốn quota
      log(`scene ${s.id}: job ${videoId} — đang render...`);

      url = await waitFor(videoId);
    }

    const bytes = await download(url, file);
    delete jobs[s.id];
    await saveJobs(jobsFile, jobs);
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

// `caption` trong scenes.json có thể là chuỗi (1 dòng suốt clip) hoặc mảng chuỗi (các dòng
// ngắn hiện lần lượt, chia đều thời lượng clip).
// WrapStyle 0 = tự xuống dòng theo lề (WrapStyle 2 từng làm câu dài tràn khỏi khung 720px).
// marginV = khoảng cách từ đáy khung; mặc định 240 để chữ không bị nút/mô tả của TikTok/Shorts che.
async function writeAss(file, scenes, durations, font, marginV = 240) {
  const head = [
    "[Script Info]",
    "ScriptType: v4.00+",
    "PlayResX: 720",
    "PlayResY: 1280",
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Cap,${font},44,&H00FFFFFF,&H000000FF,&H00141414,&H80000000,0,0,0,0,100,100,0,0,1,3,1,2,36,36,${marginV},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"
  ];

  let t = 0;
  const events = [];
  scenes.forEach((s, i) => {
    const dur = durations[i] || s.seconds;
    const lines = [].concat(s.caption ?? "").map((x) => String(x).trim()).filter(Boolean);
    if (lines.length) {
      const from = t + 0.3;
      const to = Math.max(from + 1.2, t + dur - 0.3);
      const slot = (to - from) / lines.length;
      lines.forEach((line, k) => {
        const start = from + k * slot;
        const end = k === lines.length - 1 ? to : start + slot;
        const fade = Math.min(200, Math.floor(((end - start) * 1000) / 4));
        const text = `{\\fad(${fade},${fade})}${line.replace(/\r?\n/g, "\\N")}`;
        events.push(`Dialogue: 0,${assTime(start)},${assTime(end)},Cap,,0,0,0,,${text}`);
      });
    }
    t += dur;
  });

  await fs.writeFile(file, [...head, ...events, ""].join("\n"), "utf8");
  return t;
}

// ---------- concat ----------
async function concat({ scenes, clipsDir, outFile, outDir, burnCaptions, font, captionMargin }) {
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
    const total = await writeAss(path.join(outDir, assName), scenes, durs, font, captionMargin);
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

// ---------- kiem tra ffmpeg/ffprobe truoc khi thuc thi ----------
async function checkFFmpeg() {
  try {
    await run(FFMPEG, ["-version"]);
    await run(FFPROBE, ["-version"]);
    return true;
  } catch {
    return false;
  }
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
const captionMargin = Math.max(0, Math.round(Number(opt("caption-margin", 240)))) || 0;
const jobsFile = path.join(outDir, "jobs.json");

const totalSec = scenes.reduce((a, s) => a + Number(s.seconds || 0), 0);
log(`kịch bản: ${scenes.length} scene · ${totalSec}s · model ${cfg.model || "agnes-video-2.5-flash"} · ${cfg.size || "720P"} ${cfg.aspectRatio || "9:16"}`);

// Kiem tra ffmpeg/ffprobe truoc khi lam thuc te (tru dry-run chi xem truoc)
if (!dryRun && (cmd === "make" || cmd === "concat" || cmd === "all")) {
  const ffOk = await checkFFmpeg();
  if (!ffOk) {
    console.error(
      "Thieu ffmpeg/ffprobe.\n" +
      "  Cai dat ffmpeg tu https://ffmpeg.org/download.html va them vao PATH,\n" +
      "  hoac dat bien moi truong FFMPEG_PATH / FFPROBE_PATH dan den ffmpeg.exe/ffprobe.exe.\n" +
      "  Neu chay dang .exe, dat ffmpeg.exe/ffprobe.exe cung thu muc voi file .exe."
    );
    process.exit(1);
  }
}

if (cmd === "make" || cmd === "all") {
  await make({ key: dryRun ? "" : apiKey(), scenes, clipsDir, jobsFile, only, force, dryRun, cfg });
}
if (cmd === "concat" || cmd === "all") {
  await concat({ scenes, clipsDir, outFile, outDir, burnCaptions, font, captionMargin });
}
if (!["make", "concat", "all"].includes(cmd)) {
  console.error(`Lệnh không hợp lệ: ${cmd}\nDùng: make | concat | all`);
  process.exit(1);
}
