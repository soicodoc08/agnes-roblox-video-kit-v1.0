/**
 * test_proxy.mjs — giả lập Block Story Studio (src/video.js) gọi proxy → mock Agnes.
 * Phần 1: multipart + model "sora-2" + size "720x1280" → Agnes nhận JSON đúng chuẩn,
 *         poll /v1/videos/{id}, tải /content và bytes khớp file mẫu.
 * Phần 2: hàng đợi — Agnes trả 429 / tạo job dồn dập → proxy nhận job ngay (id "q_..."), gửi lên Agnes
 *         theo thứ tự cách nhau --min-interval, lưu {id → id Agnes} (không lưu key) và khôi phục sau khi khởi động lại.
 * Phần 3: Agnes treo khi tạo job → proxy timeout (504), không tự thử lại, job sau vẫn chạy.
 * Phần 4: DELETE hủy job đang xếp hàng; job app không hỏi trạng thái bị bỏ (khỏi tốn quota); tỉ lệ khung hình lạ.
 * Phần 5: job đang chờ gửi sống sót qua khởi động lại proxy (không lưu key; lấy lại key từ lần poll kế tiếp).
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
const HPROXY_PORT = 4314;
const HMOCK_PORT = 4315;
const DPROXY_PORT = 4316;
const DMOCK_PORT = 4317;
const EPROXY_PORT = 4318;
const EMOCK_PORT = 4319;
const KEY = "agnes_test_key";
const PROXY = `http://127.0.0.1:${PROXY_PORT}/v1`;
const QPROXY = `http://127.0.0.1:${QPROXY_PORT}/v1`;
const HPROXY = `http://127.0.0.1:${HPROXY_PORT}/v1`;
const DPROXY = `http://127.0.0.1:${DPROXY_PORT}/v1`;
const EPROXY = `http://127.0.0.1:${EPROXY_PORT}/v1`;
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
const stateFileE = path.join(os.tmpdir(), `agnes-proxy-state-e-${process.pid}.json`);
const mockCount = async (port) => (await fetch(`http://127.0.0.1:${port}/_count`)).json();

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

  // 7) size lạ → đổi về tỉ lệ Agnes hỗ trợ gần nhất (trước đây 1024x1792 thành "4:7" và bị Agnes từ chối)
  for (const [size, want] of [
    ["1024x1792", "9:16"],
    ["1792x1024", "16:9"],
    ["1024x1024", "1:1"],
    ["2560x1080", "21:9"],
    ["800x600", "4:3"],
    ["600x800", "3:4"],
    ["720P", "9:16"], // không phải WxH → mặc định dọc
  ]) {
    const f = new FormData();
    f.append("prompt", `aspect ${size}`);
    f.append("seconds", "4");
    f.append("size", size);
    const rr = await fetch(`${PROXY}/videos`, { method: "POST", headers: AUTH, body: f });
    const lastA = await (await fetch(`http://127.0.0.1:${MOCK_PORT}/_last`)).json();
    check(`size ${size} → aspect ${want}`, rr.status === 200 && lastA.aspect_ratio === want, `status=${rr.status} aspect=${lastA.aspect_ratio}`);
  }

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

  // ---------- Phần 3: Agnes treo khi tạo job ----------
  console.log("\n-- Agnes treo --");
  start(MOCK, ["--port", String(HMOCK_PORT), "--hang-first", "1"]);
  start(PROXY_JS, [
    "--port", String(HPROXY_PORT),
    "--upstream", `http://127.0.0.1:${HMOCK_PORT}`,
    "--min-interval", "0",
    "--upstream-timeout", "600",
    "--state-file", "none",
  ]);
  check("mock (treo) lên", await waitHealth(`http://127.0.0.1:${HMOCK_PORT}/health`));
  check("proxy (timeout) lên", await waitHealth(`http://127.0.0.1:${HPROXY_PORT}/health`));
  const tH = Date.now();
  res = await postJson(HPROXY, "upstream hang A");
  const hBody = await res.json();
  check("treo: proxy trả 504 sau timeout thay vì treo mãi", res.status === 504 && Date.now() - tH < 5000, `status=${res.status} ${Date.now() - tH}ms`);
  check("treo: thông báo nói rõ không tự thử lại", JSON.stringify(hBody).includes("không tự thử lại"), JSON.stringify(hBody).slice(0, 160));
  res = await postJson(HPROXY, "after hang B");
  const hJob = await res.json();
  check("treo: job sau đó vẫn gửi được (proxy không bị kẹt)", res.status === 200 && hJob.id === "vid_abc123", `status=${res.status} id=${hJob.id}`);
  const hc = await mockCount(HMOCK_PORT);
  check("treo: không tự gửi lại sau timeout (tránh tạo job trùng)", hc.attempts === 2 && hc.creates === 1, `attempts=${hc.attempts} creates=${hc.creates}`);

  // ---------- Phần 4: hủy job + job mồ côi ----------
  console.log("\n-- hủy job / job mồ côi --");
  // Agnes trả 429 hai lần đầu; retry-delay rất dài nên job nằm yên trong hàng đợi suốt test.
  start(MOCK, ["--port", String(DMOCK_PORT), "--rate-limit-first", "2"]);
  start(PROXY_JS, [
    "--port", String(DPROXY_PORT),
    "--upstream", `http://127.0.0.1:${DMOCK_PORT}`,
    "--min-interval", "300",
    "--retry-delay", "60000",
    "--orphan-timeout", "900",
    "--state-file", "none",
  ]);
  check("mock (429) lên", await waitHealth(`http://127.0.0.1:${DMOCK_PORT}/health`));
  check("proxy (mồ côi) lên", await waitHealth(`http://127.0.0.1:${DPROXY_PORT}/health`));
  const dA = await (await postJson(DPROXY, "orphan A")).json(); // thử Agnes → 429 → vào hàng đợi
  const dB = await (await postJson(DPROXY, "cancel B")).json();
  const dC = await (await postJson(DPROXY, "keepalive C")).json();
  check("3 job đều xếp hàng", [dA, dB, dC].every((j) => String(j.id).startsWith("q_") && j.status === "queued"), [dA.id, dB.id, dC.id].join(","));

  res = await fetch(`${DPROXY}/videos/${dB.id}`, { method: "DELETE", headers: AUTH });
  const delBody = await res.json();
  check("DELETE job đang xếp hàng → 200 deleted", res.status === 200 && delBody.deleted === true && delBody.id === dB.id, JSON.stringify(delBody));
  res = await fetch(`${DPROXY}/videos/${dB.id}`, { headers: AUTH });
  check("job đã hủy → GET 404", res.status === 404, `status=${res.status}`);
  res = await fetch(`${DPROXY}/videos/${dB.id}`, { method: "DELETE", headers: AUTH });
  check("DELETE lần 2 → 404", res.status === 404, `status=${res.status}`);
  res = await fetch(`${DPROXY}/videos/${dC.id}`, { method: "DELETE" });
  check("DELETE thiếu Authorization → 401", res.status === 401, `status=${res.status}`);

  // C được app hỏi liên tục (giữ sống), A thì không ai hỏi → bị bỏ sau --orphan-timeout.
  const firstC = await (await fetch(`${DPROXY}/videos/${dC.id}`, { headers: AUTH })).json();
  check("C: vị trí dồn lên 2 sau khi hủy B", firstC.status === "queued" && firstC.queue_position === 2, `pos=${firstC.queue_position}`);
  let lastC = firstC;
  for (let i = 0; i < 10; i++) {
    await sleep(200);
    lastC = await (await fetch(`${DPROXY}/videos/${dC.id}`, { headers: AUTH })).json();
  }
  check("C: vẫn xếp hàng dù đã qua --orphan-timeout (app còn hỏi)", lastC.status === "queued" && lastC.queue_position === 1, `status=${lastC.status} pos=${lastC.queue_position}`);
  const aFinal = await (await fetch(`${DPROXY}/videos/${dA.id}`, { headers: AUTH })).json();
  check("A: bị hủy vì không ai hỏi trạng thái", aFinal.status === "failed" && /hủy/.test(JSON.stringify(aFinal.error)), JSON.stringify(aFinal.error).slice(0, 120));
  const dc = await mockCount(DMOCK_PORT);
  check("Agnes không nhận job nào từ A/B (chỉ 2 lần thử: A lúc đầu, C sau khi A bị bỏ)", dc.creates === 0 && dc.attempts === 2, `creates=${dc.creates} attempts=${dc.attempts}`);

  // ---------- Phần 5: job đang chờ sống sót qua khởi động lại ----------
  console.log("\n-- restart khi còn job chờ --");
  start(MOCK, ["--port", String(EMOCK_PORT), "--rate-limit-first", "1"]);
  const eArgs = (retryDelay) => [
    "--port", String(EPROXY_PORT),
    "--upstream", `http://127.0.0.1:${EMOCK_PORT}`,
    "--min-interval", "300",
    "--retry-delay", String(retryDelay),
    "--state-file", stateFileE,
  ];
  let eproxy = start(PROXY_JS, eArgs(60000));
  check("mock (restart) lên", await waitHealth(`http://127.0.0.1:${EMOCK_PORT}/health`));
  check("proxy (restart) lên", await waitHealth(`http://127.0.0.1:${EPROXY_PORT}/health`));
  const eJob = await (await postJson(EPROXY, "survive restart E")).json();
  check("E: job vào hàng đợi (Agnes 429)", String(eJob.id).startsWith("q_") && eJob.status === "queued", `id=${eJob.id}`);
  const stateE = fs.existsSync(stateFileE) ? fs.readFileSync(stateFileE, "utf8") : "";
  check("E: file trạng thái lưu job chờ (id + nội dung)", stateE.includes(eJob.id) && stateE.includes("survive restart E"));
  check("E: file trạng thái KHÔNG chứa API key", stateE.length > 0 && !stateE.includes(KEY));
  await stop(eproxy);
  eproxy = start(PROXY_JS, eArgs(300));
  check("E: proxy lên lại", await waitHealth(`http://127.0.0.1:${EPROXY_PORT}/health`));
  await sleep(900);
  let ec = await mockCount(EMOCK_PORT);
  check("E: sau restart chưa gửi gì lên Agnes khi chưa có key", ec.creates === 0 && ec.attempts === 1, `creates=${ec.creates} attempts=${ec.attempts}`);
  const eDone = await pollUntil(EPROXY, eJob.id);
  check("E: app hỏi trạng thái → job tiếp tục và completed", eDone.j.status === "completed" && eDone.j.id === eJob.id, `seen=${[...new Set(eDone.seen)].join(">")}`);
  ec = await mockCount(EMOCK_PORT);
  check("E: Agnes nhận đúng 1 job", ec.creates === 1, `creates=${ec.creates}`);
} catch (e) {
  console.error("TEST ERROR:", e);
  failed += 1;
} finally {
  for (const p of procs) p.kill();
  for (const f of [stateFile, stateFileE]) {
    try {
      fs.rmSync(f, { force: true });
    } catch {}
  }
}

console.log(failed ? `\n${failed} kiểm tra THẤT BẠI` : "\nTẤT CẢ PASS");
process.exit(failed ? 1 : 0);
