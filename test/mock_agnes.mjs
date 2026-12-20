/**
 * Mock Agnes API — chỉ dùng để test proxy (không gọi mạng thật).
 * Mô phỏng đúng các luật Agnes Video 2.5 Flash:
 *   - POST /v1/videos: JSON bắt buộc size="720P", model "agnes-video-2.5-flash", aspect_ratio hợp lệ
 *   - GET  /agnesapi?video_id=..&model_name=..  → lần 1 in_progress, lần 2 completed + url
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const PORT = Number(argv[argv.indexOf("--port") + 1] || 4311);
const KEY = "agnes_test_key";
const SAMPLE = path.join(HERE, "sample.mp4");

let polls = 0;
let lastBody = null;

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
    if (body.model !== "agnes-video-2.5-flash") return json(400, { error: { message: "unsupported model" } });
    if (body.size !== "720P") return json(400, { error: { message: "size must be 720P" } });
    if (!["9:16", "16:9"].includes(body.aspect_ratio)) return json(400, { error: { message: "bad aspect_ratio" } });
    if (!(Number(body.seconds) >= 4 && Number(body.seconds) <= 12)) return json(400, { error: { message: "seconds 4-12" } });
    if (!body.prompt) return json(400, { error: { message: "prompt required" } });
    polls = 0;
    return json(200, { id: "task_abc", task_id: "task_abc", video_id: "vid_abc123", status: "queued", progress: 0 });
  }

  if (req.method === "GET" && url.pathname === "/agnesapi") {
    if (!authOk) return json(401, { error: { message: "Invalid token" } });
    const vid = url.searchParams.get("video_id");
    if (vid !== "vid_abc123") return json(404, { error: { message: "video not found" } });
    if (url.searchParams.get("model_name") !== "agnes-video-2.5-flash") {
      return json(400, { error: { message: "model_name required" } });
    }
    polls += 1;
    if (polls === 1) return json(200, { id: "task_abc", video_id: vid, status: "in_progress", progress: 50 });
    return json(200, {
      id: "task_abc",
      video_id: vid,
      status: "completed",
      progress: 100,
      url: `http://127.0.0.1:${PORT}/files/sample.mp4`,
    });
  }

  if (req.method === "GET" && url.pathname === "/files/sample.mp4") {
    if (!fs.existsSync(SAMPLE)) return json(500, { error: { message: "sample.mp4 missing" } });
    const b = fs.readFileSync(SAMPLE);
    res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": b.length });
    return res.end(b);
  }

  json(404, { error: { message: "not found" } });
});

server.listen(PORT, "127.0.0.1", () => console.log(`[mock] http://127.0.0.1:${PORT}`));
