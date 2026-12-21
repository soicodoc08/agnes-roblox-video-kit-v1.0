/**
 * Mock Agnes API — chỉ dùng để test (không gọi mạng thật).
 * Mô phỏng đúng các luật Agnes Video 2.5 Flash:
 *   - POST /v1/videos: JSON bắt buộc size="720P", model "agnes-video-2.5-flash", aspect_ratio thuộc
 *     21:9, 16:9, 4:3, 1:1, 3:4, 9:16 (tỉ lệ khác → 400)
 *   - GET  /agnesapi?video_id=..&model_name=..  → in_progress cho tới lần poll thứ --complete-after
 *     (mặc định 2: lần 1 in_progress, lần 2 completed + url)
 *
 * Tham số:
 *   --port N              cổng (mặc định 4311)
 *   --complete-after N    số lần poll để job completed (mặc định 2)
 *   --rate-limit-first N  N lần POST đầu tiên trả 429 (mô phỏng giới hạn 1 video/phút)
 *   --hang-first N        N lần POST đầu tiên không bao giờ trả lời (mô phỏng Agnes treo)
 *
 * Endpoint phụ để test:
 *   GET /_last                       body JSON của POST gần nhất
 *   GET /_count                      { creates, attempts, times[] }  (times = thời điểm tạo job, ms)
 *   GET /_config?complete_after=N    đổi --complete-after khi đang chạy
 *   GET /_config?poll_hang=N         N lần poll kế tiếp không bao giờ trả lời
 *   GET /_config?corrupt=N           N lần tải file kế tiếp trả về dữ liệu rác (20000 byte) thay vì sample.mp4
 *
 * Job đầu tiên có video_id "vid_abc123", các job sau "vid_abc123_2", "vid_abc123_3", ...
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const num = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined && Number.isFinite(Number(argv[i + 1])) ? Number(argv[i + 1]) : def;
};
const PORT = num("port", 4311);
const KEY = "agnes_test_key";
const SAMPLE = path.join(HERE, "sample.mp4");

let completeAfter = num("complete-after", 2);
let rateLimitLeft = num("rate-limit-first", 0);
let hangLeft = num("hang-first", 0);
let pollHangLeft = 0;
let corruptLeft = 0;
let attempts = 0;
let lastBody = null;
const created = []; // { id, at }
const pollCount = new Map(); // video_id -> số lần đã poll

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const json = (code, obj) => {
    const b = Buffer.from(JSON.stringify(obj));
    res.writeHead(code, { "Content-Type": "application/json", "Content-Length": b.length });
    res.end(b);
  };
  const authOk = (req.headers.authorization || "") === `Bearer ${KEY}`;

  if (url.pathname === "/health") return json(200, { ok: true });
  if (url.pathname === "/_last") return json(200, lastBody || {});
  if (url.pathname === "/_count") return json(200, { creates: created.length, attempts, times: created.map((c) => c.at) });
  if (url.pathname === "/_config") {
    const v = Number(url.searchParams.get("complete_after"));
    if (Number.isFinite(v) && v > 0) completeAfter = v;
    for (const [param, set] of [
      ["poll_hang", (n) => (pollHangLeft = n)],
      ["corrupt", (n) => (corruptLeft = n)],
    ]) {
      const n = Number(url.searchParams.get(param));
      if (url.searchParams.has(param) && Number.isFinite(n) && n >= 0) set(n);
    }
    return json(200, { complete_after: completeAfter, poll_hang: pollHangLeft, corrupt: corruptLeft });
  }

  if (req.method === "POST" && url.pathname === "/v1/videos") {
    if (!authOk) return json(401, { error: { message: "Invalid token", type: "AgnesAI_error" } });
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return json(400, { error: { message: "invalid json" } });
    }
    lastBody = body;
    attempts += 1;
    if (hangLeft > 0) {
      hangLeft -= 1;
      return; // không bao giờ trả lời — client phải tự timeout
    }
    if (rateLimitLeft > 0) {
      rateLimitLeft -= 1;
      return json(429, { error: { message: "rate limit: 1 video per minute", type: "AgnesAI_error" } });
    }
    if (body.model !== "agnes-video-2.5-flash") return json(400, { error: { message: "unsupported model" } });
    if (body.size !== "720P") return json(400, { error: { message: "size must be 720P" } });
    if (!["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"].includes(body.aspect_ratio)) {
      return json(400, { error: { message: `bad aspect_ratio ${body.aspect_ratio}` } });
    }
    if (!(Number(body.seconds) >= 4 && Number(body.seconds) <= 12)) return json(400, { error: { message: "seconds 4-12" } });
    if (!body.prompt) return json(400, { error: { message: "prompt required" } });

    const id = created.length === 0 ? "vid_abc123" : `vid_abc123_${created.length + 1}`;
    created.push({ id, at: Date.now() });
    pollCount.set(id, 0);
    return json(200, { id: `task_${id}`, task_id: `task_${id}`, video_id: id, status: "queued", progress: 0 });
  }

  if (req.method === "GET" && url.pathname === "/agnesapi") {
    if (!authOk) return json(401, { error: { message: "Invalid token" } });
    if (pollHangLeft > 0) {
      pollHangLeft -= 1;
      return; // không bao giờ trả lời
    }
    const vid = url.searchParams.get("video_id");
    if (!pollCount.has(vid)) return json(404, { error: { message: "video not found" } });
    if (url.searchParams.get("model_name") !== "agnes-video-2.5-flash") {
      return json(400, { error: { message: "model_name required" } });
    }
    const n = pollCount.get(vid) + 1;
    pollCount.set(vid, n);
    if (n < completeAfter) return json(200, { id: `task_${vid}`, video_id: vid, status: "in_progress", progress: 50 });
    return json(200, {
      id: `task_${vid}`,
      video_id: vid,
      status: "completed",
      progress: 100,
      url: `http://127.0.0.1:${PORT}/files/sample.mp4`,
    });
  }

  if (req.method === "GET" && url.pathname === "/files/sample.mp4") {
    if (!fs.existsSync(SAMPLE)) return json(500, { error: { message: "sample.mp4 missing" } });
    const b = corruptLeft > 0 ? Buffer.alloc(20000, 0x78) : fs.readFileSync(SAMPLE);
    if (corruptLeft > 0) corruptLeft -= 1;
    res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": b.length });
    return res.end(b);
  }

  json(404, { error: { message: "not found" } });
});

server.listen(PORT, "127.0.0.1", () => console.log(`[mock] http://127.0.0.1:${PORT}`));
