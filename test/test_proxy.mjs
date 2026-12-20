/**
 * test_proxy.mjs — giả lập Block Story Studio (src/video.js) gọi proxy → mock Agnes.
 * Kiểm tra: multipart + model "sora-2" + size "720x1280" → Agnes nhận JSON đúng chuẩn,
 * poll /v1/videos/{id}, tải /content và bytes khớp file mẫu.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOCK_PORT = 4311;
const PROXY_PORT = 4310;
const KEY = "agnes_test_key";
const PROXY = `http://127.0.0.1:${PROXY_PORT}/v1`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitHealth(url, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch {}
    await sleep(150);
  }
  return false;
}
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

let failed = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
  if (!cond) failed += 1;
}

const mock = spawn(process.execPath, [path.join(HERE, "mock_agnes.mjs"), "--port", String(MOCK_PORT)], { stdio: "ignore" });
const proxy = spawn(process.execPath, [path.join(HERE, "..", "openai_video_proxy.mjs"), "--port", String(PROXY_PORT), "--upstream", `http://127.0.0.1:${MOCK_PORT}`], { stdio: "ignore" });

try {
  check("mock lên", await waitHealth(`http://127.0.0.1:${MOCK_PORT}/health`));
  check("proxy lên", await waitHealth(`http://127.0.0.1:${PROXY_PORT}/health`));

  const sample = fs.readFileSync(path.join(HERE, "sample.mp4"));

  // 1) Giống hệt BlockStoryStudio: multipart, model "sora-2", size "720x1280", kèm ảnh tham chiếu
  const form = new FormData();
  form.append("model", "sora-2");
  form.append("prompt", "Roblox blocky avatar in a dark bedroom, phone glowing, 2:58 AM");
  form.append("seconds", "8");
  form.append("size", "720x1280");
  form.append("input_reference", new Blob([Buffer.from("fake-png-bytes")], { type: "image/png" }), "scene.png");

  let res = await fetch(`${PROXY}/videos`, { method: "POST", headers: { Authorization: `Bearer ${KEY}` }, body: form });
  let job = await res.json();
  check("POST /videos 200", res.status === 200, `status=${res.status}`);
  check("job.id là video_id của Agnes", job.id === "vid_abc123", `id=${job.id}`);
  check("trả status queued", job.status === "queued");

  const last = await (await fetch(`http://127.0.0.1:${MOCK_PORT}/_last`)).json();
  check("upstream: model đổi sang agnes-video-2.5-flash", last.model === "agnes-video-2.5-flash", last.model);
  check("upstream: size=720P", last.size === "720P", last.size);
  check("upstream: aspect_ratio=9:16", last.aspect_ratio === "9:16", last.aspect_ratio);
  check("upstream: mode=text, seconds=8", last.mode === "text" && last.seconds === "8", `${last.mode}/${last.seconds}`);

  // 2) Poll như app (5s/lần, ở đây 200ms cho nhanh)
  let status = job.status;
  let polls = 0;
  while (!["completed", "failed", "cancelled"].includes(status) && polls < 10) {
    await sleep(200);
    const r = await fetch(`${PROXY}/videos/${encodeURIComponent(job.id)}`, { headers: { Authorization: `Bearer ${KEY}` } });
    const j = await r.json();
    status = String(j.status || "");
    check(`poll ${polls + 1}: id giữ nguyên`, j.id === "vid_abc123", `status=${status}`);
    polls += 1;
  }
  check("job → completed", status === "completed", `sau ${polls} lần poll`);

  // 3) Tải content
  const c = await fetch(`${PROXY}/videos/${job.id}/content`, { headers: { Authorization: `Bearer ${KEY}` } });
  const buf = Buffer.from(await c.arrayBuffer());
  check("GET content 200 + video/mp4", c.status === 200 && (c.headers.get("content-type") || "").includes("video/mp4"));
  check("bytes khớp sample.mp4", sha(buf) === sha(sample), `${buf.length} bytes`);

  // 4) 1280x720 + 12s → 16:9
  const f2 = new FormData();
  f2.append("model", "agnes-video-2.5-flash");
  f2.append("prompt", "test landscape");
  f2.append("seconds", "12");
  f2.append("size", "1280x720");
  res = await fetch(`${PROXY}/videos`, { method: "POST", headers: { Authorization: `Bearer ${KEY}` }, body: f2 });
  check("POST 1280x720 200", res.status === 200);
  const last2 = await (await fetch(`http://127.0.0.1:${MOCK_PORT}/_last`)).json();
  check("1280x720 → aspect 16:9", last2.aspect_ratio === "16:9", JSON.stringify(last2.aspect_ratio));
  check("seconds 12 giữ nguyên", last2.seconds === "12", last2.seconds);

  // 5) Key sai → lỗi 401 được chuyển tiếp
  const f3 = new FormData();
  f3.append("prompt", "x");
  res = await fetch(`${PROXY}/videos`, { method: "POST", headers: { Authorization: "Bearer wrong_key" }, body: f3 });
  check("key sai → 401", res.status === 401, `status=${res.status}`);

  // 6) JSON body cũng nhận
  res = await fetch(`${PROXY}/videos`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "sora-2", prompt: "json body", seconds: "4", size: "720x1280" }),
  });
  check("POST JSON body 200", res.status === 200);
} catch (e) {
  console.error("TEST ERROR:", e);
  failed += 1;
} finally {
  proxy.kill();
  mock.kill();
}

console.log(failed ? `\n${failed} kiểm tra THẤT BẠI` : "\nTẤT CẢ PASS");
process.exit(failed ? 1 : 0);
