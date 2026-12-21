#!/usr/bin/env node
/**
 * openai_video_proxy.mjs — cầu nối giữa app kiểu OpenAI Videos (Block Story Studio)
 * và Agnes Video 2.5 Flash.
 *
 * App gọi (multipart):
 *   POST {baseUrl}/videos              -> { id }
 *   GET  {baseUrl}/videos/{id}         -> { status: completed }
 *   GET  {baseUrl}/videos/{id}/content -> bytes MP4
 *
 * Proxy này nhận đúng các request đó rồi gọi Agnes:
 *   POST {UPSTREAM}/v1/videos                      (JSON: model, prompt, seconds, mode, size=720P, aspect_ratio)
 *   GET  {UPSTREAM}/agnesapi?video_id=..&model_name=..
 *   GET  url (trong response completed)
 *
 * Hàng đợi (giới hạn 1 video/phút của bản free):
 *   - Nếu chưa tạo video nào trong --min-interval ms gần đây và hàng đợi trống, job được gửi lên
 *     Agnes ngay và app nhận luôn id thật của Agnes.
 *   - Ngược lại (hoặc Agnes trả 429), proxy nhận job, trả ngay id nội bộ "q_xxxx" với status "queued",
 *     rồi tự gửi lên Agnes theo thứ tự, cách nhau --min-interval ms, tự thử lại khi gặp 429.
 *     App chỉ cần poll như bình thường — không còn lỗi 429 khi tạo nhiều cảnh liên tiếp.
 *
 * Chạy:  node openai_video_proxy.mjs [--port 4180] [--upstream https://apihub.agnes-ai.com] [--model agnes-video-2.5-flash]
 *                                    [--min-interval 62000] [--retry-delay 60000] [--state-file out/proxy_jobs.json|none]
 * App chỉ cần đặt Base URL = http://127.0.0.1:4180/v1 và API key = key Agnes thật.
 *
 * Về API key: key lấy từ header Authorization của app. Job đang chờ trong hàng đợi giữ key trong RAM
 * cho tới khi gửi đi; key KHÔNG bao giờ được ghi ra đĩa. File trạng thái chỉ lưu {id nội bộ → id Agnes}
 * để poll tiếp được sau khi khởi động lại proxy. Job còn đang chờ trong hàng đợi thì mất khi proxy tắt.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import process from "node:process";
import { fileURLToPath } from "node:url";

const HERE = process.env.AGNES_HOME || path.dirname(fileURLToPath(import.meta.url)); // AGNES_HOME: đặt bởi app.mjs khi chạy dạng .exe
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : def;
};
const num = (v, def) => (Number.isFinite(Number(v)) ? Number(v) : def);

const PORT = Number(arg("port", process.env.PROXY_PORT || 4180));
const UPSTREAM = arg("upstream", process.env.AGNES_UPSTREAM || "https://apihub.agnes-ai.com").replace(/\/+$/, "");
const DEFAULT_MODEL = arg("model", "agnes-video-2.5-flash");
const HOST = "127.0.0.1";

const MIN_INTERVAL_MS = num(arg("min-interval", process.env.AGNES_MIN_INTERVAL_MS || 62000), 62000);
const RETRY_DELAY_MS = num(arg("retry-delay", process.env.AGNES_RETRY_DELAY_MS || 60000), 60000);
const MAX_QUEUE = 100;
const MAX_RETRIES_429 = 10; // ~10 phút chờ với retry-delay mặc định
const MAX_RETRIES_OTHER = 3; // 5xx / lỗi mạng
const JOB_TTL_MS = 24 * 3600 * 1000;
const STATE_FILE = (() => {
  const v = arg("state-file", path.join(HERE, "out", "proxy_jobs.json"));
  return /^(none|off|false|-)$/i.test(v) ? "" : path.resolve(v);
})();

const log = (msg) => console.log(`[${new Date().toLocaleTimeString("vi-VN", { hour12: false })}] ${msg}`);

/**
 * id mà app nhìn thấy -> job
 * job = { id, model, state: "queued" | "submitted" | "failed", upstreamId, url, error,
 *         key, body, attempts, nextAttemptAt, createdAt }
 */
const jobs = new Map();
/** Các job state "queued", theo thứ tự gửi lên Agnes. */
const queue = [];
let lastCreateAt = 0;
let submitting = false;
let pumpTimer = null;

// ---------- trạng thái trên đĩa (không chứa key) ----------
function loadState() {
  if (!STATE_FILE) return;
  try {
    const j = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    const now = Date.now();
    let n = 0;
    for (const [id, v] of Object.entries(j.jobs || {})) {
      if (!v || !v.upstreamId || now - (v.createdAt || 0) > JOB_TTL_MS) continue;
      const createdAt = v.createdAt || now;
      jobs.set(id, {
        id,
        model: v.model || DEFAULT_MODEL,
        state: "submitted",
        upstreamId: v.upstreamId,
        url: null,
        error: null,
        createdAt,
      });
      // Khôi phục mốc tạo job gần nhất để vẫn giữ khoảng cách 1 video/phút sau restart.
      lastCreateAt = Math.max(lastCreateAt, createdAt);
      n += 1;
    }
    if (n) log(`khôi phục ${n} job từ ${STATE_FILE}`);
  } catch {
    // chưa có file hoặc file hỏng → bắt đầu trống
  }
}

function saveState() {
  const now = Date.now();
  const out = {};
  for (const [id, j] of jobs) {
    if (now - j.createdAt > JOB_TTL_MS) {
      jobs.delete(id);
      continue;
    }
    if (j.state === "submitted") out[id] = { model: j.model, upstreamId: j.upstreamId, createdAt: j.createdAt };
  }
  if (!STATE_FILE) return;
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ jobs: out }, null, 2), "utf8");
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) {
    log(`không lưu được ${STATE_FILE}: ${e?.message || e}`);
  }
}

// ---------- http helpers ----------
function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length });
  res.end(body);
}

function errBody(message) {
  return { error: { message, type: "proxy_error" } };
}

function bearer(req) {
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ""));
  return m ? m[1].trim() : "";
}

function readBody(req, limit = 80 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body quá lớn"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** Bóc các field text từ multipart/form-data (bỏ qua file, chỉ ghi log). */
function parseMultipart(buf, boundary) {
  const fields = {};
  const files = {};
  const delim = Buffer.from(`--${boundary}`);
  let pos = buf.indexOf(delim);
  while (pos !== -1) {
    let start = pos + delim.length;
    if (buf[start] === 0x2d && buf[start + 1] === 0x2d) break; // --boundary-- kết thúc
    if (buf[start] === 0x0d && buf[start + 1] === 0x0a) start += 2;
    const next = buf.indexOf(delim, start);
    if (next === -1) break;
    let end = next;
    if (end >= 2 && buf[end - 2] === 0x0d && buf[end - 1] === 0x0a) end -= 2;
    const part = buf.subarray(start, end);
    const hEnd = part.indexOf(Buffer.from("\r\n\r\n"));
    if (hEnd !== -1) {
      const head = part.subarray(0, hEnd).toString("utf8");
      const body = part.subarray(hEnd + 4);
      const nameM = /name="([^"]*)"/i.exec(head);
      const fileM = /filename="([^"]*)"/i.exec(head);
      const name = nameM ? nameM[1] : "";
      if (fileM && name) files[name] = { filename: fileM[1], size: body.length };
      else if (name) fields[name] = body.toString("utf8");
    }
    pos = next;
  }
  return { fields, files };
}

/** "720x1280" -> "9:16"; "1280x720" -> "16:9". */
function aspectFromSize(sizeStr) {
  const m = /^(\d+)\s*x\s*(\d+)$/i.exec(String(sizeStr || "").trim());
  if (!m) return "9:16";
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (!w || !h) return "9:16";
  let a = w;
  let b = h;
  while (b) [a, b] = [b, a % b];
  return `${w / a}:${h / a}`;
}

async function callUpstream(pathname, { method = "GET", key, body } = {}) {
  const res = await fetch(`${UPSTREAM}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // không phải JSON
  }
  return { status: res.status, json, text };
}

// ---------- hàng đợi gửi job lên Agnes ----------
/** Gửi 1 job lên Agnes. Trả { ok: true, id } hoặc { ok: false, status, json, text, transient }. */
async function submit(job) {
  let up;
  try {
    up = await callUpstream("/v1/videos", { method: "POST", key: job.key, body: job.body });
  } catch (e) {
    return { ok: false, status: 502, json: null, text: String(e?.message || e), transient: true };
  }
  if (up.status >= 400 || !up.json) {
    return {
      ok: false,
      status: up.status >= 400 ? up.status : 502,
      json: up.json,
      text: up.text,
      transient: up.status === 429 || up.status >= 500,
    };
  }
  const id = up.json.video_id || up.json.id;
  if (!id) return { ok: false, status: 502, json: null, text: "Agnes không trả về video_id", transient: false };
  return { ok: true, id };
}

function markSubmitted(job, upstreamId) {
  job.state = "submitted";
  job.upstreamId = upstreamId;
  job.key = null; // không giữ key lâu hơn mức cần thiết
  job.nextAttemptAt = 0;
  lastCreateAt = Date.now();
}

function failureError(r) {
  return r.json && r.json.error ? r.json.error : { message: `Agnes lỗi HTTP ${r.status}: ${String(r.text).slice(0, 200)}` };
}

function schedulePump() {
  if (pumpTimer) {
    clearTimeout(pumpTimer);
    pumpTimer = null;
  }
  if (!queue.length || submitting) return;
  const at = Math.max(queue[0].nextAttemptAt || 0, lastCreateAt + MIN_INTERVAL_MS);
  pumpTimer = setTimeout(() => {
    pump().catch((e) => log(`lỗi hàng đợi: ${e?.message || e}`));
  }, Math.max(0, at - Date.now()));
}

async function pump() {
  pumpTimer = null;
  if (submitting || !queue.length) return;
  const job = queue[0];
  submitting = true;
  let r;
  try {
    r = await submit(job);
  } finally {
    submitting = false;
  }

  if (r.ok) {
    queue.shift();
    markSubmitted(job, r.id);
    saveState();
    log(`hàng đợi → ${job.id} gửi lên Agnes ok (${r.id}) · còn ${queue.length} job chờ`);
  } else {
    job.attempts += 1;
    const limit = r.status === 429 ? MAX_RETRIES_429 : MAX_RETRIES_OTHER;
    if (r.transient && job.attempts < limit) {
      job.nextAttemptAt = Date.now() + RETRY_DELAY_MS;
      log(`hàng đợi → ${job.id} lỗi ${r.status} (lần ${job.attempts}/${limit}) — thử lại sau ${Math.round(RETRY_DELAY_MS / 1000)}s`);
    } else {
      queue.shift();
      job.state = "failed";
      job.error = failureError(r);
      job.key = null;
      log(`hàng đợi → ${job.id} thất bại: ${String(r.text).slice(0, 200)}`);
    }
  }
  schedulePump();
}

function createResponse(job, queuedPos) {
  return {
    id: job.id,
    object: "video",
    model: job.model,
    status: "queued",
    progress: 0,
    error: null,
    seconds: job.body.seconds,
    size: "720P",
    aspect_ratio: job.body.aspect_ratio,
    ...(queuedPos ? { queue_position: queuedPos } : {}),
  };
}

function enqueue(job) {
  job.id = `q_${crypto.randomBytes(6).toString("hex")}`;
  jobs.set(job.id, job);
  queue.push(job);
  schedulePump();
  return queue.length;
}

/** Tìm job theo id app gửi lên. Id lạ không bắt đầu bằng "q_" = id Agnes gốc (vd. sau khi proxy khởi động lại). */
function lookup(id) {
  const known = jobs.get(id);
  if (known) return known;
  if (id.startsWith("q_")) return null;
  return { id, model: DEFAULT_MODEL, state: "submitted", upstreamId: id, url: null, error: null, createdAt: Date.now() };
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "GET" && (pathname === "/health" || pathname === "/")) {
    return sendJson(res, 200, {
      ok: true,
      service: "agnes-openai-video-proxy",
      upstream: UPSTREAM,
      model: DEFAULT_MODEL,
      queued: queue.length,
      min_interval_ms: MIN_INTERVAL_MS,
    });
  }

  // POST .../videos — tạo job
  if (req.method === "POST" && pathname.endsWith("/videos")) {
    const key = bearer(req);
    if (!key) return sendJson(res, 401, errBody("Thiếu header Authorization: Bearer <Agnes API key>"));

    const raw = await readBody(req);
    const ct = String(req.headers["content-type"] || "").toLowerCase();
    let fields = {};
    let fileNames = [];
    if (ct.includes("multipart/form-data")) {
      const bm = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
      if (!bm) return sendJson(res, 400, errBody("multipart thiếu boundary"));
      const parsed = parseMultipart(raw, (bm[1] || bm[2]).trim());
      fields = parsed.fields;
      fileNames = Object.keys(parsed.files);
    } else if (ct.includes("application/json")) {
      try {
        fields = JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, "")) || {};
      } catch {
        return sendJson(res, 400, errBody("JSON không hợp lệ"));
      }
    }

    const prompt = String(fields.prompt || "").trim();
    if (!prompt) return sendJson(res, 400, errBody("prompt trống"));

    const reqModel = String(fields.model || "").trim();
    const model = /^agnes-video/i.test(reqModel) ? reqModel : DEFAULT_MODEL;
    const seconds = String(Math.min(12, Math.max(4, Math.round(Number(fields.seconds) || 8))));
    const aspect = aspectFromSize(fields.size);
    const body = { model, prompt, seconds, mode: "text", size: "720P", aspect_ratio: aspect };
    const refNote = `ảnh tham chiếu bỏ qua: ${fileNames.join(",") || "không có"}`;

    if (queue.length >= MAX_QUEUE) {
      return sendJson(res, 429, errBody(`Hàng đợi của proxy đã đầy (${MAX_QUEUE} job). Đợi các video trước xong rồi thử lại.`));
    }

    const job = {
      id: null,
      model,
      state: "queued",
      upstreamId: null,
      url: null,
      error: null,
      key,
      body,
      attempts: 0,
      nextAttemptAt: 0,
      createdAt: Date.now(),
    };

    // Đường nhanh: không có gì đang chờ và đã đủ khoảng cách → gửi ngay, trả id thật của Agnes
    // (và báo lỗi 4xx của Agnes — vd. key sai — thẳng về app như trước).
    const canRunNow = !submitting && queue.length === 0 && Date.now() - lastCreateAt >= MIN_INTERVAL_MS;
    if (canRunNow) {
      submitting = true;
      let r;
      try {
        r = await submit(job);
      } finally {
        submitting = false;
      }

      if (r.ok) {
        job.id = r.id;
        markSubmitted(job, r.id);
        jobs.set(job.id, job);
        saveState();
        schedulePump();
        log(`create ok → ${job.id} · ${model} · ${seconds}s · ${aspect} · ${refNote}`);
        return sendJson(res, 200, createResponse(job));
      }

      if (r.status === 429) {
        job.attempts = 1;
        job.nextAttemptAt = Date.now() + RETRY_DELAY_MS;
        const pos = enqueue(job);
        log(`Agnes 429 (giới hạn 1 video/phút) → ${job.id} vào hàng đợi, thử lại sau ${Math.round(RETRY_DELAY_MS / 1000)}s · ${refNote}`);
        return sendJson(res, 200, createResponse(job, pos));
      }

      schedulePump();
      log(`create lỗi upstream ${r.status}: ${String(r.text).slice(0, 200)}`);
      return sendJson(res, r.status >= 400 && r.status < 500 ? r.status : 502, r.json || errBody(String(r.text).slice(0, 400)));
    }

    const pos = enqueue(job);
    const waitS = Math.max(0, Math.ceil((lastCreateAt + MIN_INTERVAL_MS - Date.now()) / 1000));
    log(`create → ${job.id} vào hàng đợi (vị trí ${pos}, ~${waitS}s+) · ${model} · ${seconds}s · ${aspect} · ${refNote}`);
    return sendJson(res, 200, createResponse(job, pos));
  }

  // GET .../videos/{id}/content — tải MP4
  const contentM = /\/videos\/([^/]+)\/content$/.exec(pathname);
  if (req.method === "GET" && contentM) {
    const key = bearer(req);
    if (!key) return sendJson(res, 401, errBody("Thiếu Authorization"));
    const id = decodeURIComponent(contentM[1]);
    const job = lookup(id);
    if (!job) return sendJson(res, 404, errBody("Job không còn trong proxy (proxy đã khởi động lại khi job còn chờ?). Hãy tạo lại video."));
    if (job.state !== "submitted") return sendJson(res, 404, errBody("Video chưa render xong"));

    if (!job.url) {
      const q = `/agnesapi?video_id=${encodeURIComponent(job.upstreamId)}&model_name=${encodeURIComponent(job.model)}`;
      const up = await callUpstream(q, { key });
      if (up.json && up.json.url) job.url = up.json.url;
    }
    if (!job.url) return sendJson(res, 404, errBody("Video chưa có url tải về"));

    let dl = await fetch(job.url, { signal: AbortSignal.timeout(5 * 60_000) });
    if (!dl.ok && (dl.status === 401 || dl.status === 403)) {
      dl = await fetch(job.url, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(5 * 60_000),
      });
    }
    if (!dl.ok) return sendJson(res, 502, errBody(`Tải video từ Agnes lỗi HTTP ${dl.status}`));
    const buf = Buffer.from(await dl.arrayBuffer());
    res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": buf.length });
    res.end(buf);
    log(`content ok → ${id} · ${(buf.length / 1048576).toFixed(1)} MB`);
    return;
  }

  // GET .../videos/{id} — trạng thái
  const statusM = /\/videos\/([^/]+)$/.exec(pathname);
  if (req.method === "GET" && statusM) {
    const key = bearer(req);
    if (!key) return sendJson(res, 401, errBody("Thiếu Authorization"));
    const id = decodeURIComponent(statusM[1]);
    const job = lookup(id);
    if (!job) return sendJson(res, 404, errBody("Job không còn trong proxy (proxy đã khởi động lại khi job còn chờ?). Hãy tạo lại video."));

    if (job.state === "queued") {
      return sendJson(res, 200, {
        id,
        object: "video",
        model: job.model,
        status: "queued",
        progress: 0,
        error: null,
        queue_position: queue.indexOf(job) + 1,
      });
    }
    if (job.state === "failed") {
      return sendJson(res, 200, { id, object: "video", model: job.model, status: "failed", progress: 0, error: job.error });
    }

    const q = `/agnesapi?video_id=${encodeURIComponent(job.upstreamId)}&model_name=${encodeURIComponent(job.model)}`;
    const up = await callUpstream(q, { key });
    if (up.status >= 400 || !up.json) {
      log(`status lỗi upstream ${up.status}: ${up.text.slice(0, 200)}`);
      return sendJson(res, 502, up.json || errBody(up.text.slice(0, 400)));
    }
    const j = up.json;
    if (j.url) job.url = j.url;
    if (!jobs.has(id)) jobs.set(id, job);
    const raw = String(j.status || "").toLowerCase();
    const status = raw === "completed" ? "completed" : raw === "failed" ? "failed" : "in_progress";
    if (status !== "in_progress") log(`status ${id} → ${status}`);
    return sendJson(res, 200, {
      id,
      object: "video",
      model: job.model,
      status,
      progress: Number(j.progress) || 0,
      error: status === "failed" ? j.error || { message: "Agnes render failed" } : null,
    });
  }

  return sendJson(res, 404, errBody(`Không hỗ trợ: ${req.method} ${pathname}`));
}

loadState();

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    log(`lỗi: ${err?.message || err}`);
    if (!res.headersSent) sendJson(res, 502, errBody(String(err?.message || err)));
    else res.end();
  });
});

server.listen(PORT, HOST, () => {
  log(`proxy sẵn sàng tại http://${HOST}:${PORT}/v1  →  ${UPSTREAM} (${DEFAULT_MODEL})`);
  log("Trong Block Story Studio: Base URL = http://127.0.0.1:" + PORT + "/v1 · API key = key Agnes · Model = " + DEFAULT_MODEL);
  log(`Hàng đợi: gửi lên Agnes cách nhau tối thiểu ${Math.round(MIN_INTERVAL_MS / 1000)}s, tự thử lại khi gặp 429.`);
  log("Giữ cửa sổ này mở trong lúc tạo video. Ctrl+C để dừng.");
});
