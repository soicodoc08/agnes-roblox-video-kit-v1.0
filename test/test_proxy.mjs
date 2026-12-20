/**
 * test_proxy.mjs — giả lập Block Story Studio (src/video.js) gọi proxy → mock Agnes.
 * Phần 1: multipart + model "sora-2" + size "720x1280" → Agnes nhận JSON đúng chuẩn,
 *         poll /v1/videos/{id}, tải /content và bytes khớp file mẫu.
 * Phần 2: hàng đợi — Agnes trả 429 / tạo job dồn dập → proxy nhận job ngay (id "q_..."), gửi lên Agnes
 *         theo thứ tự cách nhau --min-interval, lưu {id → id Agnes} (không lưu key) và khôi phục sau khi khởi động lại.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOCK_PORT = 4311;
const PROXY_PORT = 4310;
const QMOCK_PORT = 4313;
const QPROXY_PORT = 4312;
const KEY = "agnes_test_key";
const PROXY = `http://127.0.0.1:${PROXY_PORT}/v1`;
const QPROXY = `http://127.0.0.1:${QPROXY_PORT}/v1`;
const AUTH = { Authorization: `Bearer ${KEY}` };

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

const procs = [];
function start(file, args) {
  const p = spawn(process.execPath, [file, ...args], { stdio: "ignore" });
  procs.push(p);
  return p;
}
const stop = (p) =>
  new Promise((resolve) => {
    if (p.exitCode !== null || p.signalCode) return resolve();
    p.once("exit", resolve);
    p.kill();
  });

const MOCK = path.join(HERE, "mock_agnes.mjs");
const PROXY_JS = path.join(HERE, "..", "openai_video_proxy.mjs");
const stateFile = path.join(os.tmpdir(), `agnes-proxy-state-${process.pid}.json`);

// Phần 1 không cần hàng đợi: min-interval 0, không ghi file trạng thái.
start(MOCK, ["--port", String(MOCK_PORT)]);
start(PROXY_JS, ["--port", String(PROXY_PORT), "--upstream", `http://127.0.0.1:${MOCK_PORT}`, "--min-interval", "0", "--state-file", "none"]);

async function postJson(base, prompt, seconds = "8") {
  return fetch(`${base}/videos`, {
    method: "POST",
    headers: { ...AUTH, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "sora-2", prompt, seconds, size: "720x1280" }),
  });
}

async function pollUntil(base, id, ms = 15000) {
  const t0 = Date.now();
  let j = {};
  const seen = [];
  while (Date.now() - t0 < ms) {
    const r = await fetch(`${base}/videos/${encodeURIComponent(id)}`, { headers: AUTH });
    j = await r.json();
    seen.push(j.status);
    if (["completed", "failed", "cancelled"].includes(String(j.status))) break;
    await sleep(150);
  }
  return { j, seen };
}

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

  // ---------- Phần 2: hàng đợi ----------
  console.log("\n-- hàng đợi --");
  // Mock: 429 ở lần POST đầu. Proxy: cách nhau 1.5s, thử lại sau 0.3s khi gặp 429.
  start(MOCK, ["--port", String(QMOCK_PORT), "--rate-limit-first", "1"]);
  let qproxy = start(PROXY_JS, [
    "--port", String(QPROXY_PORT),
    "--upstream", `http://127.0.0.1:${QMOCK_PORT}`,
    "--min-interval", "1500",
    "--retry-delay", "300",
    "--state-file", stateFile,
  ]);
  check("mock (429) lên", await waitHealth(`http://127.0.0.1:${QMOCK_PORT}/health`));
  check("proxy (hàng đợi) lên", await waitHealth(`http://127.0.0.1:${QPROXY_PORT}/health`));

  // A: Agnes trả 429 → proxy KHÔNG treo request, nhận job vào hàng đợi
  const tA = Date.now();
  res = await postJson(QPROXY, "queue job A");
  const jobA = await res.json();
  check("A: POST 200 dù Agnes trả 429", res.status === 200, `status=${res.status}`);
  check("A: nhận id nội bộ q_... + status queued", String(jobA.id).startsWith("q_") && jobA.status === "queued", `id=${jobA.id}`);
  check("A: trả lời nhanh (không giữ request chờ retry)", Date.now() - tA < 2000, `${Date.now() - tA}ms`);

  // B: gửi ngay sau đó → xếp sau A
  res = await postJson(QPROXY, "queue job B");
  const jobB = await res.json();
  check("B: vào hàng đợi, xếp sau A", String(jobB.id).startsWith("q_") && jobB.queue_position === 2, `id=${jobB.id} pos=${jobB.queue_position}`);
  check("A và B có id khác nhau", jobA.id !== jobB.id);

  // Poll A tới khi xong (id luôn là id nội bộ)
  const pa = await pollUntil(QPROXY, jobA.id);
  check("A: completed", pa.j.status === "completed", `seen=${[...new Set(pa.seen)].join(">")}`);
  check("A: id giữ nguyên là id nội bộ", pa.j.id === jobA.id);

  // Poll B
  const pb = await pollUntil(QPROXY, jobB.id);
  check("B: completed", pb.j.status === "completed", `seen=${[...new Set(pb.seen)].join(">")}`);

  const cnt = await (await fetch(`http://127.0.0.1:${QMOCK_PORT}/_count`)).json();
  check("Agnes nhận đúng 2 job (không gửi trùng)", cnt.creates === 2, `creates=${cnt.creates}`);
  check("Agnes thấy 3 lần POST (1 lần 429 + 2 job)", cnt.attempts === 3, `attempts=${cnt.attempts}`);
  const gap = cnt.times[1] - cnt.times[0];
  check("2 job cách nhau ≥ min-interval (~1.5s)", gap >= 1400, `${gap}ms`);

  // Tải content bằng id nội bộ
  const ca = await fetch(`${QPROXY}/videos/${jobA.id}/content`, { headers: AUTH });
  const bufA = Buffer.from(await ca.arrayBuffer());
  check("A: GET content qua id nội bộ khớp sample.mp4", ca.status === 200 && sha(bufA) === sha(sample), `${bufA.length} bytes`);

  // File trạng thái: có ánh xạ, KHÔNG có API key
  const stateRaw = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, "utf8") : "";
  check("file trạng thái chứa id nội bộ → id Agnes", stateRaw.includes(jobA.id) && stateRaw.includes("vid_abc123"));
  check("file trạng thái KHÔNG chứa API key", stateRaw.length > 0 && !stateRaw.includes(KEY));

  // Khởi động lại proxy → vẫn poll tiếp được job đã gửi
  await stop(qproxy);
  qproxy = start(PROXY_JS, [
    "--port", String(QPROXY_PORT),
    "--upstream", `http://127.0.0.1:${QMOCK_PORT}`,
    "--min-interval", "1500",
    "--retry-delay", "300",
    "--state-file", stateFile,
  ]);
  check("proxy (hàng đợi) lên lại", await waitHealth(`http://127.0.0.1:${QPROXY_PORT}/health`));
  const afterRestart = await pollUntil(QPROXY, jobA.id, 5000);
  check("sau restart: job A vẫn poll được → completed", afterRestart.j.status === "completed" && afterRestart.j.id === jobA.id, afterRestart.j.status);

  // Id nội bộ không còn trong proxy → 404 rõ ràng (không treo)
  res = await fetch(`${QPROXY}/videos/q_deadbeef0000`, { headers: AUTH });
  check("id nội bộ lạ → 404", res.status === 404, `status=${res.status}`);
} catch (e) {
  console.error("TEST ERROR:", e);
  failed += 1;
} finally {
  for (const p of procs) p.kill();
  try {
    fs.rmSync(stateFile, { force: true });
  } catch {}
}

console.log(failed ? `\n${failed} kiểm tra THẤT BẠI` : "\nTẤT CẢ PASS");
process.exit(failed ? 1 : 0);
