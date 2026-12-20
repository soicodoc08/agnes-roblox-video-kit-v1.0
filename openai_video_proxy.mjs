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
 * Chạy:  node openai_video_proxy.mjs [--port 4180] [--upstream https://apihub.agnes-ai.com] [--model agnes-video-2.5-flash]
 * App chỉ cần đặt Base URL = http://127.0.0.1:4180/v1 và API key = key Agnes thật.
 * Key được chuyển tiếp nguyên từ header Authorization của app, proxy không lưu key.
 */
import http from "node:http";
import process from "node:process";

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : def;
};

const PORT = Number(arg("port", process.env.PROXY_PORT || 4180));
const UPSTREAM = arg("upstream", process.env.AGNES_UPSTREAM || "https://apihub.agnes-ai.com").replace(/\/+$/, "");
const DEFAULT_MODEL = arg("model", "agnes-video-2.5-flash");
const HOST = "127.0.0.1";

const log = (msg) => console.log(`[${new Date().toLocaleTimeString("vi-VN", { hour12: false })}] ${msg}`);

/** videoId -> { model, url } */
const jobs = new Map();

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

async function handle(req, res) {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "GET" && (pathname === "/health" || pathname === "/")) {
    return sendJson(res, 200, { ok: true, service: "agnes-openai-video-proxy", upstream: UPSTREAM, model: DEFAULT_MODEL });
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

    // Thử lại tối đa 2 lần khi Agnes trả 429 (giới hạn 1 video/phút của bản free).
    let up = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      up = await callUpstream("/v1/videos", { method: "POST", key, body });
      if (up.status !== 429 || attempt === 2) break;
      log(`Agnes 429 (giới hạn 1 video/phút) — chờ 60s rồi thử lại (lần ${attempt + 2}/3)`);
      await new Promise((r) => setTimeout(r, 60000));
    }
    if (up.status >= 400 || !up.json) {
      log(`create lỗi upstream ${up.status}: ${up.text.slice(0, 200)}`);
      return sendJson(res, up.status >= 400 && up.status < 500 ? up.status : 502, up.json || errBody(up.text.slice(0, 400)));
    }
    const videoId = up.json.video_id || up.json.id;
    if (!videoId) {
      log("create: upstream không trả video_id");
      return sendJson(res, 502, errBody("Agnes không trả về video_id"));
    }
    jobs.set(videoId, { model, url: null });
    log(`create ok → ${videoId} · ${model} · ${seconds}s · ${aspect} · ảnh tham chiếu bỏ qua: ${fileNames.join(",") || "không có"}`);
    return sendJson(res, 200, {
      id: videoId,
      object: "video",
      model,
      status: "queued",
      progress: 0,
      seconds,
      size: "720P",
      aspect_ratio: aspect,
    });
  }

  // GET .../videos/{id}/content — tải MP4
  const contentM = /\/videos\/([^/]+)\/content$/.exec(pathname);
  if (req.method === "GET" && contentM) {
    const key = bearer(req);
    if (!key) return sendJson(res, 401, errBody("Thiếu Authorization"));
    const id = decodeURIComponent(contentM[1]);
    const job = jobs.get(id) || { model: DEFAULT_MODEL, url: null };

    if (!job.url) {
      const q = `/agnesapi?video_id=${encodeURIComponent(id)}&model_name=${encodeURIComponent(job.model)}`;
      const up = await callUpstream(q, { key });
      if (up.json && up.json.url) job.url = up.json.url;
    }
    if (!job.url) return sendJson(res, 404, errBody("Video chưa có url tải về"));

    let dl = await fetch(job.url);
    if (!dl.ok && (dl.status === 401 || dl.status === 403)) {
      dl = await fetch(job.url, { headers: { Authorization: `Bearer ${key}` } });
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
    const job = jobs.get(id) || { model: DEFAULT_MODEL, url: null };
    const q = `/agnesapi?video_id=${encodeURIComponent(id)}&model_name=${encodeURIComponent(job.model)}`;
    const up = await callUpstream(q, { key });
    if (up.status >= 400 || !up.json) {
      log(`status lỗi upstream ${up.status}: ${up.text.slice(0, 200)}`);
      return sendJson(res, 502, up.json || errBody(up.text.slice(0, 400)));
    }
    const j = up.json;
    if (j.url) job.url = j.url;
    jobs.set(id, job);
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
  log("Giữ cửa sổ này mở trong lúc tạo video. Ctrl+C để dừng.");
});
