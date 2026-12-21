#!/usr/bin/env node
/**
 * agnes.mjs — tạo clip AI bằng Agnes Video 2.5 Flash rồi ghép thành video dọc 60s.
 *
 *   node agnes.mjs make   --key agnes_xxx        # tạo + tải các clip còn thiếu
 *   node agnes.mjs make   --dry-run              # chỉ in prompt, không gọi API
 *   node agnes.mjs concat --burn-captions        # ghép clip + chèn phụ đề tiếng Việt
 *   node agnes.mjs all    --key agnes_xxx        # make + concat (mặc định)
 *   node agnes.mjs check  [--only 1,3]           # kiểm tra clip: đọc được không, khung đen, đứng hình
 *   node agnes.mjs takes  [--only 3]             # liệt kê các bản cũ của clip (được giữ khi làm lại bằng --force)
 *   node agnes.mjs restore --only 3 [--take 2]   # quay lại bản cũ (bản hiện tại được cất thành một bản cũ)
 *
 * Key cũng có thể đặt qua biến môi trường AGNES_API_KEY.
 * Cần Node 18+ (dùng fetch) và ffmpeg/ffprobe trong PATH (hoặc FFMPEG_PATH / FFPROBE_PATH).
 *
 * Resume: mỗi job đã tạo được ghi vào <out-dir>/jobs.json (không chứa API key). Nếu script bị tắt
 * hoặc timeout giữa chừng, chạy lại `make` sẽ poll tiếp job cũ thay vì tạo job mới (không tốn thêm quota).
 *
 * Phiên bản clip: làm lại một clip đã có (--force) không còn ghi đè mất bản cũ; bản cũ được cất vào
 * <clips-dir>/takes/scene_NN.tK.mp4 (giữ tối đa --keep-takes 5 bản mỗi cảnh, 0 = không giữ).
 * Mỗi clip tải về được kiểm tra trước khi thay bản cũ: file hỏng thì bị loại, khung đen / đứng hình thì chỉ cảnh báo.
 *
 * Mạng: mọi request có timeout (--request-timeout ms, mặc định 30000). Agnes không phản hồi khi TẠO job thì
 * không tự thử lại (job có thể đã được tạo → tránh tạo trùng, tốn quota).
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
const REQUEST_TIMEOUT_MS = Math.max(100, Number(opt("request-timeout", 30000)) || 30000);
const DOWNLOAD_TIMEOUT_MS = Math.max(REQUEST_TIMEOUT_MS, 120000);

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
    "-show_entries", "format=duration:stream=codec_type,width,height",
    "-of", "json",
    file
  ]);
  const j = JSON.parse(out);
  const vs = (j.streams || []).find((s) => s.codec_type === "video");
  return {
    dur: Number(j.format?.duration) || 0,
    hasAudio: (j.streams || []).some((s) => s.codec_type === "audio"),
    hasVideo: !!vs,
    width: vs?.width || 0,
    height: vs?.height || 0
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

// fetch có timeout (gồm cả lúc đọc body). Hết giờ → Error có noResponse = true.
async function request(url, init = {}, { ms = REQUEST_TIMEOUT_MS, as = "text" } = {}) {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
    const body = as === "buffer" ? Buffer.from(await res.arrayBuffer()) : await res.text();
    return { res, body };
  } catch (e) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") {
      const err = new Error(`không có phản hồi từ ${new URL(url).host} sau ${ms / 1000}s`);
      err.noResponse = true;
      throw err;
    }
    throw e;
  }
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
  const { res, body: text } = await request(`${BASE}/v1/videos`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error(`POST /v1/videos ${res.status}: ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

async function pollJob(key, videoId, cfg, timeoutMs) {
  const model = cfg.model || "agnes-video-2.5-flash";
  const url = `${BASE}/agnesapi?video_id=${encodeURIComponent(videoId)}&model_name=${encodeURIComponent(model)}`;
  const started = Date.now();
  let lastPct = -1;
  let netFails = 0;
  while (Date.now() - started < timeoutMs) {
    let res;
    let text;
    try {
      ({ res, body: text } = await request(url, { headers: { Authorization: `Bearer ${key}` } }));
    } catch (e) {
      // Lỗi mạng / Agnes không phản hồi: chịu được vài lần liên tiếp rồi mới bỏ (job vẫn được giữ trong jobs.json).
      if (++netFails > 5) {
        throw new Error(`mất kết nối khi poll job ${videoId} (${e.message}) — chạy lại make để poll tiếp job này`);
      }
      log(`  poll lỗi (${e.message}) — thử lại (${netFails}/5)`);
      await sleep(POLL_MS * 2);
      continue;
    }
    netFails = 0;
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
  const { res, body: buf } = await request(url, {}, { ms: DOWNLOAD_TIMEOUT_MS, as: "buffer" });
  if (!res.ok) throw new Error(`download ${res.status}`);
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
async function make({ key, scenes, clipsDir, jobsFile, only, force, dryRun, cfg, keepTakes = 5 }) {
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
          if (e.noResponse) {
            // Agnes có thể đã nhận và tạo job nhưng ta không biết video_id → thử lại sẽ tạo job trùng, tốn quota.
            throw new Error(`scene ${s.id}: tạo job — ${e.message}; không tự thử lại để tránh tạo job trùng (chạy lại lệnh make nếu muốn thử lại)`);
          }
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

    // Tải về file tạm, kiểm tra, rồi mới thay bản cũ — tải lỗi hoặc file hỏng thì bản cũ còn nguyên.
    const part = `${file}.part`;
    const bytes = await download(url, part);
    let report = null;
    try {
      report = await inspectClip(part, Number(s.seconds));
    } catch (e) {
      if (e.code === "ENOENT") {
        log("không tìm thấy ffprobe/ffmpeg — bỏ qua bước kiểm tra clip");
      } else {
        await fs.rm(part, { force: true });
        throw new Error(
          `scene ${s.id}: clip tải về bị hỏng (${String(e.message).split("\n")[0]}). Job vẫn được giữ — chạy lại lệnh make để tải lại; nếu vẫn hỏng thì dùng --force để tạo job mới.`
        );
      }
    }
    const archived = await installClip({ clipsDir, id: s.id, file, part, keep: keepTakes });
    delete jobs[s.id];
    await saveJobs(jobsFile, jobs);
    log(`scene ${s.id}: xong → ${path.basename(file)} (${(bytes / 1048576).toFixed(1)} MB)`);
    if (archived) log(`  bản cũ được giữ ở takes/${path.basename(archived)} — quay lại bằng: node agnes.mjs restore --only ${s.id}`);
    for (const w of report?.warnings || []) log(`  ⚠ scene ${s.id}: ${w}`);
  }
}

// ---------- clip: kiểm tra + giữ phiên bản ----------
const pad2 = (id) => String(id).padStart(2, "0");
const clipPath = (clipsDir, id) => path.join(clipsDir, `scene_${pad2(id)}.mp4`);
const takesDir = (clipsDir) => path.join(clipsDir, "takes");

const BLACK_WARN = 0.35; // ≥ 35% thời lượng là khung đen → cảnh báo
const FREEZE_WARN = 0.5; // ≥ 50% thời lượng đứng hình → cảnh báo

// Phát hiện khung đen / đứng hình bằng ffmpeg. Chỉ là heuristic để cảnh báo, không chặn: cảnh kinh dị tối là bình thường,
// nên "đen" ở đây là gần như toàn bộ khung hình đen (pic_th 0.98, pix_th 0.06) kéo dài ≥ 0.4s.
async function analyzeClip(file, dur) {
  const { err } = await run(FFMPEG, [
    "-hide_banner", "-nostats", "-i", file, "-an",
    "-vf", "scale=-2:180,blackdetect=d=0.4:pic_th=0.98:pix_th=0.06,freezedetect=n=-50dB:d=1.5",
    "-f", "null", "-"
  ]);
  let black = 0;
  for (const m of err.matchAll(/black_duration:\s*([\d.]+)/g)) black += Number(m[1]);
  let freeze = 0;
  let open = null; // freeze đang mở (chưa thấy freeze_duration) → kéo dài tới hết clip
  for (const line of err.split(/\r?\n/)) {
    let m = /freeze_start:\s*([\d.]+)/.exec(line);
    if (m) {
      open = Number(m[1]);
      continue;
    }
    m = /freeze_duration:\s*([\d.]+)/.exec(line);
    if (m) {
      freeze += Number(m[1]);
      open = null;
    }
  }
  if (open !== null && dur > open) freeze += dur - open;
  return { black: Math.min(black, dur), freeze: Math.min(freeze, dur) };
}

// Ném lỗi nếu file không đọc được / không có video (= file hỏng). Khung đen, đứng hình, lệch thời lượng chỉ thành cảnh báo.
// Lỗi có code ENOENT nghĩa là không có ffprobe/ffmpeg.
async function inspectClip(file, expectedSec) {
  const info = await probe(file);
  if (!info.hasVideo || !info.dur) throw new Error("không có luồng video hoặc thời lượng bằng 0");
  const warnings = [];
  let black = 0;
  let freeze = 0;
  try {
    ({ black, freeze } = await analyzeClip(file, info.dur));
    if (black >= info.dur * BLACK_WARN) warnings.push(`${Math.round((black / info.dur) * 100)}% thời lượng là khung đen`);
    if (freeze >= info.dur * FREEZE_WARN) warnings.push(`${Math.round((freeze / info.dur) * 100)}% thời lượng đứng hình`);
  } catch (e) {
    if (e.code === "ENOENT") throw e;
    warnings.push("không phân tích được khung đen / đứng hình");
  }
  if (expectedSec && Math.abs(info.dur - expectedSec) > Math.max(1.5, expectedSec * 0.2)) {
    warnings.push(`thời lượng ${info.dur.toFixed(1)}s, kịch bản yêu cầu ${expectedSec}s`);
  }
  return { ...info, black, freeze, warnings };
}

async function listTakes(clipsDir, id) {
  const re = new RegExp(`^scene_${pad2(id)}\\.t(\\d+)\\.mp4$`);
  let names = [];
  try {
    names = await fs.readdir(takesDir(clipsDir));
  } catch {
    return [];
  }
  return names
    .map((name) => {
      const m = re.exec(name);
      return m ? { n: Number(m[1]), file: path.join(takesDir(clipsDir), name) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.n - b.n);
}

// Cất `file` thành bản cũ tiếp theo (hoặc số `n` chỉ định). Trả về đường dẫn bản cũ.
async function archiveClip(clipsDir, id, file, n) {
  const takes = await listTakes(clipsDir, id);
  const num = n ?? (takes.length ? takes[takes.length - 1].n + 1 : 1);
  await fs.mkdir(takesDir(clipsDir), { recursive: true });
  const dest = path.join(takesDir(clipsDir), `scene_${pad2(id)}.t${num}.mp4`);
  await fs.rename(file, dest);
  return dest;
}

async function pruneTakes(clipsDir, id, keep) {
  const takes = await listTakes(clipsDir, id);
  for (const t of takes.slice(0, Math.max(0, takes.length - keep))) {
    await fs.rm(t.file, { force: true });
    log(`  xóa bản cũ quá hạn: takes/${path.basename(t.file)} (giữ tối đa ${keep} bản)`);
  }
}

// Đặt clip mới (file tạm `part`) vào chỗ `file`; clip cũ (nếu có) được cất vào takes/ khi keep > 0.
async function installClip({ clipsDir, id, file, part, keep }) {
  let archived = null;
  if (keep > 0 && existsSync(file)) archived = await archiveClip(clipsDir, id, file);
  await fs.rename(part, file);
  if (archived) await pruneTakes(clipsDir, id, keep);
  return archived;
}

async function checkClips({ scenes, clipsDir, only }) {
  let bad = 0;
  let warned = 0;
  for (const s of scenes) {
    if (only.length && !only.includes(s.id)) continue;
    const f = clipPath(clipsDir, s.id);
    if (!existsSync(f)) {
      bad += 1;
      log(`scene ${s.id}: ✗ thiếu clip`);
      continue;
    }
    try {
      const r = await inspectClip(f, Number(s.seconds));
      const head = `scene ${s.id}: ${r.dur.toFixed(1)}s · ${r.width}x${r.height} · đen ${r.black.toFixed(1)}s · đứng hình ${r.freeze.toFixed(1)}s`;
      if (r.warnings.length) {
        warned += 1;
        log(`${head} · ⚠ ${r.warnings.join("; ")}`);
      } else {
        log(`${head} · OK`);
      }
    } catch (e) {
      bad += 1;
      log(`scene ${s.id}: ✗ ${e.code === "ENOENT" ? "không tìm thấy ffprobe/ffmpeg" : String(e.message).split("\n")[0]}`);
    }
  }
  log(`kiểm tra xong: ${bad} lỗi, ${warned} cảnh báo`);
  if (bad) process.exitCode = 1;
}

async function showTakes({ scenes, clipsDir, only }) {
  let any = false;
  for (const s of scenes) {
    if (only.length && !only.includes(s.id)) continue;
    const takes = await listTakes(clipsDir, s.id);
    if (!takes.length) continue;
    any = true;
    log(`scene ${s.id}: ${takes.length} bản cũ → ${takes.map((t) => `t${t.n}`).join(", ")} (thư mục ${takesDir(clipsDir)})`);
  }
  if (!any) log("chưa có bản cũ nào (bản cũ chỉ được giữ khi làm lại clip bằng --force)");
}

// Đổi chỗ: bản được chọn thành bản hiện tại, bản hiện tại được cất thành bản cũ mới (không mất bản nào).
async function restoreClip({ clipsDir, id, take, keep }) {
  const takes = await listTakes(clipsDir, id);
  if (!takes.length) throw new Error(`scene ${id}: chưa có bản cũ nào`);
  const chosen = take ? takes.find((t) => t.n === take) : takes[takes.length - 1];
  if (!chosen) throw new Error(`scene ${id}: không có bản cũ t${take}. Hiện có: ${takes.map((t) => `t${t.n}`).join(", ")}`);
  const file = clipPath(clipsDir, id);
  const tmp = `${file}.swap`;
  const nextN = takes[takes.length - 1].n + 1;
  await fs.rename(chosen.file, tmp);
  let archived = null;
  if (existsSync(file)) archived = await archiveClip(clipsDir, id, file, nextN);
  await fs.rename(tmp, file);
  log(`scene ${id}: đã quay lại bản t${chosen.n}` + (archived ? `; bản trước đó được cất thành takes/${path.basename(archived)}` : ""));
  if (keep > 0) await pruneTakes(clipsDir, id, keep);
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
const cm = Number(opt("caption-margin", 240));
const captionMargin = Number.isFinite(cm) && cm >= 0 ? Math.round(cm) : 240; // giá trị sai → mặc định 240
const kt = Number(opt("keep-takes", 5));
const keepTakes = Number.isFinite(kt) && kt >= 0 ? Math.round(kt) : 5;
const takeN = Math.round(Number(opt("take", 0))) || 0;
const jobsFile = path.join(outDir, "jobs.json");

const totalSec = scenes.reduce((a, s) => a + Number(s.seconds || 0), 0);
log(`kịch bản: ${scenes.length} scene · ${totalSec}s · model ${cfg.model || "agnes-video-2.5-flash"} · ${cfg.size || "720P"} ${cfg.aspectRatio || "9:16"}`);

if (cmd === "make" || cmd === "all") {
  await make({ key: dryRun ? "" : apiKey(), scenes, clipsDir, jobsFile, only, force, dryRun, cfg, keepTakes });
}
if (cmd === "concat" || cmd === "all") {
  await concat({ scenes, clipsDir, outFile, outDir, burnCaptions, font, captionMargin });
}
if (cmd === "check") await checkClips({ scenes, clipsDir, only });
if (cmd === "takes") await showTakes({ scenes, clipsDir, only });
if (cmd === "restore") {
  if (only.length !== 1) {
    console.error("restore cần đúng 1 cảnh: node agnes.mjs restore --only 3 [--take 2]");
    process.exit(1);
  }
  await restoreClip({ clipsDir, id: only[0], take: takeN, keep: keepTakes });
}
if (!["make", "concat", "all", "check", "takes", "restore"].includes(cmd)) {
  console.error(`Lệnh không hợp lệ: ${cmd}\nDùng: make | concat | all | check | takes | restore`);
  process.exit(1);
}
