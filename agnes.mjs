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
const FETCH_TIMEOUT_MS = 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;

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

// Mô tả nhân vật cố định được prepend vào prompt mọi cảnh. Bỏ các mệnh đề đã có
// nguyên văn trong prompt cảnh để tránh lặp style (vd: "blocky R15", "gray hoodie").
function normPromptText(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}
function scenePrompt(scene, cfg) {
  const base = String(scene.prompt || "").trim();
  const character = String(cfg.character || "").trim();
  if (!character) return base;
  if (!base) return character;
  const baseNorm = ` ${normPromptText(base)} `;
  const charNorm = normPromptText(character);
  if (charNorm && baseNorm.includes(` ${charNorm} `)) return base;
  const clauses = character.split(/[,;.\n]+/).map((x) => x.trim()).filter(Boolean);
  const missing = clauses.filter((cl) => {
    const n = normPromptText(cl);
    return n && !baseNorm.includes(` ${n} `);
  });
  if (!missing.length) return base;
  return `${missing.join(", ")}\n${base}`;
}

async function createJob(key, scene, cfg) {
  const body = {
    model: cfg.model || "agnes-video-2.5-flash",
    prompt: scenePrompt(scene, cfg),
    seconds: String(scene.seconds),
    mode: "text",
    size: cfg.size || "720P",
    aspect_ratio: cfg.aspectRatio || "9:16"
  };
  const res = await fetch(`${BASE}/v1/videos`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`POST /v1/videos ${res.status}: ${text.slice(0, 400)}`);
    err.status = res.status;
    throw err;
  }
  return JSON.parse(text);
}

async function pollJob(key, videoId, cfg, timeoutMs) {
  const model = cfg.model || "agnes-video-2.5-flash";
  const url = `${BASE}/agnesapi?video_id=${encodeURIComponent(videoId)}&model_name=${encodeURIComponent(model)}`;
  const started = Date.now();
  let lastPct = -1;
  while (Date.now() - started < timeoutMs) {
    let res;
    try {
      res = await fetch(url, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });
    } catch (e) {
      // Lỗi mạng / timeout tạm thời: tiếp tục poll tới khi hết POLL_TIMEOUT_MS.
      log(`  lỗi mạng khi poll: ${e?.message || e} — thử lại`);
      await sleep(POLL_MS);
      continue;
    }
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 429) {
        await sleep(10000);
        continue;
      }
      if (res.status >= 500 || res.status === 408) {
        log(`  Agnes ${res.status} khi poll — thử lại`);
        await sleep(POLL_MS);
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

async function download(url, file, key) {
  const get = (headers = {}) =>
    fetch(url, { headers, signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  let res = await get();
  if (!res.ok && (res.status === 401 || res.status === 403) && key) {
    res = await get({ Authorization: `Bearer ${key}` });
  }
  if (!res.ok) throw new Error(`download ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 10000) throw new Error(`file tải về quá nhỏ (${buf.length} bytes)`);
  const tmp = `${file}.part`;
  try {
    await fs.writeFile(tmp, buf);
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  return buf.length;
}

// ---------- jobs.json (resume) ----------
// Chỉ lưu video_id + chữ ký kịch bản của từng scene. KHÔNG lưu API key.
function jobSig(scene, cfg) {
  const parts = [
    cfg.model || "agnes-video-2.5-flash",
    scenePrompt(scene, cfg),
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
      log(`  prompt: ${scenePrompt(s, cfg)}`);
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
          // Chỉ retry lỗi tạm thời (mạng, 429, 5xx); 4xx khác như prompt/key sai thì dừng ngay.
          const transient = !e.status || e.status === 429 || e.status >= 500;
          if (!transient || attempt >= 3) throw e;
          log(`scene ${s.id}: tạo job lỗi tạm thời (${e.message}) — thử lại sau 65s`);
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

    const bytes = await download(url, file, key);
    let info;
    try {
      info = await probe(file);
    } catch (e) {
      if (e.code === "ENOENT") throw e; // thiếu ffprobe: giữ file đã tải để lần sau dùng tiếp
      await fs.rm(file, { force: true });
      throw new Error(`clip tải về không đọc được: ${path.basename(file)} (${e.message.slice(0, 200)})`);
    }
    if (!info.dur) {
      await fs.rm(file, { force: true });
      throw new Error(`clip tải về không hợp lệ (không đọc được thời lượng): ${path.basename(file)}`);
    }
    delete jobs[s.id];
    await saveJobs(jobsFile, jobs);
    log(`scene ${s.id}: xong → ${path.basename(file)} (${(bytes / 1048576).toFixed(1)} MB)`);
  }
}

// ---------- captions (ASS) ----------
function assTime(sec) {
  const cs = Math.max(0, Math.round(Number(sec) * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const c = cs % 100;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(c).padStart(2, "0")}`;
}

// `caption` trong scenes.json có thể là chuỗi (1 dòng suốt clip) hoặc mảng chuỗi (các dòng
// ngắn hiện lần lượt, chia đều thời lượng clip).
// WrapStyle 0 = tự xuống dòng theo lề (WrapStyle 2 từng làm câu dài tràn khỏi khung 720px).
// marginV = khoảng cách từ đáy khung; mặc định ~18.75% chiều cao (240 trên 1280).
async function writeAss(file, scenes, durations, font, marginV, width, height) {
  const safeFont = String(font || "Arial").replace(/[,\r\n]/g, " ").trim() || "Arial";
  const fontSize = Math.round((44 * width) / 720);
  const marginH = Math.round((36 * width) / 720);
  const head = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Cap,${safeFont},${fontSize},&H00FFFFFF,&H000000FF,&H00141414,&H80000000,0,0,0,0,100,100,0,0,1,3,1,2,${marginH},${marginH},${marginV},1`,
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
        // Bỏ ngoặc nhọn để không bị libass hiểu nhầm thành override tag.
        const safe = line.replace(/\r?\n/g, "\\N").replace(/[{}]/g, "");
        const text = `{\\fad(${fade},${fade})}${safe}`;
        events.push(`Dialogue: 0,${assTime(start)},${assTime(end)},Cap,,0,0,0,,${text}`);
      });
    }
    t += dur;
  });

  await fs.writeFile(file, [...head, ...events, ""].join("\n"), "utf8");
  return { total: t, lines: events.length };
}

// ---------- concat ----------
function outputSize(cfg) {
  const a = String(cfg.aspectRatio || "9:16");
  if (a === "16:9") return [1280, 720];
  if (a === "1:1") return [720, 720];
  if (a === "4:5") return [720, 900];
  return [720, 1280];
}

async function concat({ scenes, clipsDir, outFile, outDir, burnCaptions, font, captionMargin, cfg }) {
  await fs.mkdir(outDir, { recursive: true });
  const [W, H] = outputSize(cfg);
  const FPS = Math.max(1, Math.round(Number(cfg.fps) || 24));
  const marginV = captionMargin == null ? Math.round(H * 0.1875) : captionMargin;
  const grade = flag("no-grade")
    ? ""
    : ",eq=contrast=1.05:brightness=-0.03:saturation=0.95,colorbalance=rs=-0.04:gs=0.0:bs=0.04";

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
      `[${v}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,` +
      `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${FPS},format=yuv420p${grade}[v${i}]`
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
    const ass = await writeAss(path.join(outDir, assName), scenes, durs, font, marginV, W, H);
    log(`phụ đề: ${assName} (${ass.lines} dòng, ~${ass.total.toFixed(1)}s)`);
    chains.push(`[vcat]ass=${assName}[vout]`);
    vmap = "[vout]";
  }

  args.push(
    "-filter_complex", chains.join(";"),
    "-map", vmap, "-map", "[aout]",
    "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p", "-r", String(FPS),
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
const captionMarginRaw = opt("caption-margin", null);
const captionMargin = captionMarginRaw == null ? null : Math.max(0, Math.round(Number(captionMarginRaw)) || 0);
const jobsFile = path.join(outDir, "jobs.json");

const totalSec = scenes.reduce((a, s) => a + Number(s.seconds || 0), 0);
const outCfg = `${cfg.aspectRatio || "9:16"} · ${cfg.fps || 24}fps`;
log(`kịch bản: ${scenes.length} scene · ${totalSec}s · model ${cfg.model || "agnes-video-2.5-flash"} · ${cfg.size || "720P"} · ${outCfg}`);

if (cmd === "make" || cmd === "all") {
  await make({ key: dryRun ? "" : apiKey(), scenes, clipsDir, jobsFile, only, force, dryRun, cfg });
}
if (cmd === "concat" || cmd === "all") {
  await concat({ scenes, clipsDir, outFile, outDir, burnCaptions, font, captionMargin, cfg });
}
if (!["make", "concat", "all"].includes(cmd)) {
  console.error(`Lệnh không hợp lệ: ${cmd}\nDùng: make | concat | all`);
  process.exit(1);
}
