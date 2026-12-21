/**
 * test_ui.mjs — kiểm tra ui_server.mjs trong thư mục tạm (không đụng scenes.json / out thật).
 *  - ui.html parse được như JS hợp lệ; cảnh báo clip cũ + key sessionStorage/Ghi nhớ
 *  - status: phát hiện clip cũ khi đổi seconds/prompt/character hoặc thiếu/sai metadata; liệt kê file mồ côi
 *  - PUT/GET /api/scenes lưu character, giữ nguyên id cảnh, ghi atomic; từ chối id trùng
 *  - POST /api/backup-scenes chép scenes.json vào out/trash
 *  - DELETE /api/clip/:id, POST /api/cleanup, POST /api/reset chuyển file vào out/trash thay vì xóa thẳng
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clipMetaFor, clipMetaPath, clipPath, writeJsonAtomicSync } from "../clip_meta.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
  if (!cond) failed += 1;
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const home = fs.mkdtempSync(path.join(os.tmpdir(), "agnes-ui-test-"));
for (const f of ["ui.html", "agnes.mjs"]) fs.copyFileSync(path.join(ROOT, f), path.join(home, f));
const initial = JSON.parse(fs.readFileSync(path.join(ROOT, "scenes.json"), "utf8"));
fs.writeFileSync(path.join(home, "scenes.json"), JSON.stringify(initial, null, 2), "utf8");

const outDir = path.join(home, "out");
const clipsDir = path.join(outDir, "clips");
fs.mkdirSync(clipsDir, { recursive: true });
for (const id of [1, 2]) {
  fs.writeFileSync(clipPath(clipsDir, id), "dummy");
  writeJsonAtomicSync(clipMetaPath(clipsDir, id), clipMetaFor(initial.scenes.find((s) => s.id === id), initial));
}
fs.writeFileSync(`${clipPath(clipsDir, 2)}.part`, "dummy");
fs.writeFileSync(path.join(outDir, "jobs.json"), JSON.stringify({ jobs: { 99: { videoId: "vid_test" } } }), "utf8");
fs.writeFileSync(path.join(outDir, "captions.ass"), "[Script Info]\n", "utf8");
fs.writeFileSync(path.join(outDir, "roblox_horror_60s.mp4"), "dummy", "utf8");

// Kiểm tra cú pháp JS trong ui.html (tách thẻ <script> cuối).
const html = fs.readFileSync(path.join(ROOT, "ui.html"), "utf8");
const script = (html.match(/<script>([\s\S]*?)<\/script>/) || [])[1] || "";
const scriptFile = path.join(home, "ui-script.mjs");
fs.writeFileSync(scriptFile, script, "utf8");
const syntax = spawnSync(process.execPath, ["--check", scriptFile], { encoding: "utf8" });
check("ui.html: script hợp lệ cú pháp", syntax.status === 0, syntax.stderr.trim().slice(0, 200));
check("ui.html: có ô character + nút reset/xóa clip/dọn clip", /id="character"/.test(html) && /id="reset"/.test(html) && /id="clean"/.test(html) && /Xóa clip/.test(html));
check("ui.html: gửi character lên /api/script", /character:\$\("#character"\)\.value\.trim\(\)/.test(html));
check("ui.html: cảnh báo key + nút xóa khóa", /không mã hóa/.test(html) && /id="k_clear"/.test(html) && /Xóa khóa đã lưu/.test(html));
check("ui.html: mặc định sessionStorage, ghi nhớ localStorage là tùy chọn", /id="k_remember"/.test(html) && /sessionStorage\.getItem\("bs_cfg"\)/.test(html) && /localStorage\.setItem\("bs_cfg"/.test(html));
check("ui.html: cảnh báo clip cũ + gửi forceStale", /id="staleWarn"/.test(html) && /forceStale=true/.test(html) && /clip cũ — cần tạo lại/.test(html));
check("ui.html: xóa cảnh tự lưu + dọn clip mồ côi", /cleanupClips\(\)/.test(html) && /data\.scenes\.length<=1/.test(html));

const port = await freePort();
const BASE = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [path.join(ROOT, "ui_server.mjs")], {
  env: { ...process.env, AGNES_HOME: home, UI_PORT: String(port) },
  stdio: "ignore",
});

async function waitHealth(ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(`${BASE}/api/status`);
      if (r.ok) return true;
    } catch {}
    await sleep(100);
  }
  return false;
}
async function api(pathname, { method = "GET", body, ui = true } = {}) {
  const headers = {};
  if (ui) headers["X-UI"] = "1";
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetch(`${BASE}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}

try {
  check("ui_server lên", await waitHealth());

  let r = await api("/api/status");
  check("status ban đầu: clip [1,2] đều mới (không stale)", r.status === 200 && r.j.clips.sort().join(",") === "1,2" && Array.isArray(r.j.stale) && r.j.stale.length === 0, JSON.stringify({ clips: r.j.clips, stale: r.j.stale }));

  // Đổi metadata của clip 2 → phát hiện cũ; xóa metadata clip 1 → cũ do thiếu metadata.
  writeJsonAtomicSync(clipMetaPath(clipsDir, 2), { ...clipMetaFor(initial.scenes.find((s) => s.id === 2), initial), sig: "deadbeefdeadbeef" });
  r = await api("/api/status");
  check("status phát hiện clip 2 cũ do sig khác", r.j.stale.includes(2) && !r.j.stale.includes(1) && /thay đổi/.test(r.j.staleReasons?.[2] || ""), JSON.stringify({ stale: r.j.stale, reasons: r.j.staleReasons }));
  fs.rmSync(clipMetaPath(clipsDir, 1), { force: true });
  r = await api("/api/status");
  check("status phát hiện clip 1 cũ do thiếu metadata", r.j.stale.includes(1) && r.j.stale.includes(2) && /chưa có metadata/.test(r.j.staleReasons?.[1] || ""), JSON.stringify({ stale: r.j.stale, reasons: r.j.staleReasons }));
  // Khôi phục metadata hợp lệ để test các thao tác sau.
  for (const id of [1, 2]) writeJsonAtomicSync(clipMetaPath(clipsDir, id), clipMetaFor(initial.scenes.find((s) => s.id === id), initial));
  r = await api("/api/status");
  check("status: metadata hợp lệ trở lại → hết stale", r.j.stale.length === 0, JSON.stringify(r.j.stale));

  // Đổi seconds / prompt / character → chữ ký clip đổi → status báo clip cũ; trả lại thì hết.
  const orig = (await api("/api/scenes")).j;
  const cloneOrig = () => JSON.parse(JSON.stringify(orig));
  const putScenes = (d) => api("/api/scenes", { method: "PUT", body: d });
  let mod = cloneOrig();
  mod.scenes.find((s) => s.id === 1).seconds = mod.scenes.find((s) => s.id === 1).seconds === 8 ? 9 : 8;
  await putScenes(mod);
  r = await api("/api/status");
  check("đổi seconds cảnh 1 → chỉ clip 1 thành clip cũ", r.j.stale.length === 1 && r.j.stale[0] === 1, JSON.stringify(r.j.stale));
  mod = cloneOrig();
  mod.scenes.find((s) => s.id === 2).prompt += " changed";
  await putScenes(mod);
  r = await api("/api/status");
  check("đổi prompt cảnh 2 → chỉ clip 2 thành clip cũ", r.j.stale.length === 1 && r.j.stale[0] === 2, JSON.stringify(r.j.stale));
  mod = cloneOrig();
  mod.character = "Nhân vật khác";
  await putScenes(mod);
  r = await api("/api/status");
  check("đổi character → cả 2 clip thành clip cũ", r.j.stale.join(",") === "1,2", JSON.stringify(r.j.stale));
  await putScenes(orig);
  r = await api("/api/status");
  check("trả scenes.json về ban đầu → hết stale", r.j.stale.length === 0, JSON.stringify(r.j.stale));

  r = await api("/api/scenes");
  check("GET /api/scenes đọc được character", r.status === 200 && typeof r.j.character === "string");

  r = await api("/api/scenes", {
    method: "PUT",
    body: {
      ...r.j,
      character: "  Nhân vật cố định  ",
      scenes: [
        { id: 3, seconds: 8, caption: "A", prompt: "prompt A" },
        { id: 9, seconds: 8, caption: "B", prompt: "prompt B" },
      ],
    },
  });
  const saved = JSON.parse(fs.readFileSync(path.join(home, "scenes.json"), "utf8"));
  check("PUT /api/scenes trả 200", r.status === 200 && r.j.ok === true, JSON.stringify(r.j));
  check("character được trim và lưu", saved.character === "Nhân vật cố định", JSON.stringify(saved.character));
  check("id cảnh giữ nguyên (không đánh số lại)", saved.scenes.map((s) => s.id).join(",") === "3,9", JSON.stringify(saved.scenes.map((s) => s.id)));
  check("scenes.json ghi atomic: không còn file tmp", fs.readdirSync(home).filter((f) => /^scenes\.json.*\.tmp$/.test(f)).length === 0, JSON.stringify(fs.readdirSync(home)));

  r = await api("/api/backup-scenes", { method: "POST", body: { label: "unit-test" }, ui: false });
  check("POST /api/backup-scenes thiếu X-UI bị chặn 403", r.status === 403, `status=${r.status}`);
  const beforeBackup = fs.readFileSync(path.join(home, "scenes.json"), "utf8");
  r = await api("/api/backup-scenes", { method: "POST", body: { label: "unit-test" } });
  const backupFile = path.join(home, r.j.trashDir || "", "scenes.json");
  check("POST /api/backup-scenes chép scenes.json vào out/trash, giữ file gốc", r.status === 200 && r.j.ok === true && /^out\/trash\//.test(r.j.trashDir || "") && fs.existsSync(backupFile) && fs.readFileSync(backupFile, "utf8") === beforeBackup && fs.readFileSync(path.join(home, "scenes.json"), "utf8") === beforeBackup, JSON.stringify(r.j));

  r = await api("/api/scenes", {
    method: "PUT",
    body: { scenes: [{ id: 3, seconds: 8, prompt: "A" }, { id: 3, seconds: 8, prompt: "B" }] },
  });
  check("PUT /api/scenes từ chối id trùng", r.status === 400, `status=${r.status}`);

  r = await api("/api/clip/2", { method: "DELETE", body: {} });
  check("DELETE /api/clip/2 trả 200 + trashDir", r.status === 200 && r.j.ok === true && /^out\/trash\//.test(r.j.trashDir || ""), JSON.stringify(r.j));
  check("xóa cả clip, .part và metadata của cảnh 2 khỏi clips/", !fs.existsSync(path.join(clipsDir, "scene_02.mp4")) && !fs.existsSync(path.join(clipsDir, "scene_02.mp4.part")) && !fs.existsSync(path.join(clipsDir, "scene_02.mp4.meta.json")));
  check("clip cảnh khác còn nguyên", fs.existsSync(path.join(clipsDir, "scene_01.mp4")));
  const trashClip2 = path.join(home, r.j.trashDir || "");
  check("clip cảnh 2 được sao lưu trong out/trash (khôi phục được)", ["scene_02.mp4", "scene_02.mp4.part", "scene_02.mp4.meta.json"].every((f) => fs.existsSync(path.join(trashClip2, f))) && fs.readFileSync(path.join(trashClip2, "scene_02.mp4"), "utf8") === "dummy", JSON.stringify(fs.readdirSync(trashClip2).sort()));

  // Dọn clip mồ côi: chỉ giữ clip của id có trong scenes.json (3, 9).
  const cfgNow = JSON.parse(fs.readFileSync(path.join(home, "scenes.json"), "utf8"));
  const s9 = cfgNow.scenes.find((s) => s.id === 9);
  for (const f of ["scene_09.mp4", "scene_77.mp4", "scene_77.mp4.part", "scene_77.mp4.meta.json"]) {
    fs.writeFileSync(path.join(clipsDir, f), "dummy");
  }
  writeJsonAtomicSync(clipMetaPath(clipsDir, 9), clipMetaFor(s9, cfgNow));
  writeJsonAtomicSync(clipMetaPath(clipsDir, 77), clipMetaFor(s9, cfgNow));
  const expectedRemoved = ["scene_01.mp4", "scene_01.mp4.meta.json", "scene_77.mp4", "scene_77.mp4.meta.json", "scene_77.mp4.part"];
  r = await api("/api/status");
  check("status.orphans liệt kê đúng file clip không dùng", JSON.stringify([...(r.j.orphans || [])].sort()) === JSON.stringify(expectedRemoved), JSON.stringify(r.j.orphans));
  r = await api("/api/cleanup", { method: "POST", body: {}, ui: false });
  check("POST /api/cleanup thiếu X-UI bị chặn 403", r.status === 403, `status=${r.status}`);
  r = await api("/api/cleanup", { method: "POST", body: {} });
  check("POST /api/cleanup trả 200 + trashDir", r.status === 200 && r.j.ok === true && /^out\/trash\//.test(r.j.trashDir || ""), JSON.stringify(r.j));
  check("cleanup dọn clip mồ côi + .part + metadata, giữ clip 9", JSON.stringify(fs.readdirSync(clipsDir).sort()) === JSON.stringify(["scene_09.mp4", "scene_09.mp4.meta.json"]), JSON.stringify(fs.readdirSync(clipsDir)));
  check("cleanup báo đúng danh sách file đã dọn", JSON.stringify(r.j.removed.sort()) === JSON.stringify(expectedRemoved), JSON.stringify(r.j.removed));
  const trashClean = path.join(home, r.j.trashDir || "");
  check("cleanup chuyển file vào out/trash", expectedRemoved.every((f) => fs.existsSync(path.join(trashClean, f))), JSON.stringify(fs.readdirSync(trashClean).sort()));

  r = await api("/api/reset", { method: "POST", body: {}, ui: false });
  check("request ghi thiếu X-UI bị chặn 403", r.status === 403, `status=${r.status}`);

  r = await api("/api/reset", { method: "POST", body: {} });
  check("POST /api/reset trả 200 + trashDir", r.status === 200 && r.j.ok === true && /^out\/trash\//.test(r.j.trashDir || ""), JSON.stringify(r.j));
  const left = fs.readdirSync(clipsDir);
  check("reset dọn clip còn lại khỏi clips/", left.length === 0, JSON.stringify(left));
  check("reset dọn jobs.json, captions.ass, video cuối khỏi out/", !fs.existsSync(path.join(outDir, "jobs.json")) && !fs.existsSync(path.join(outDir, "captions.ass")) && !fs.existsSync(path.join(outDir, "roblox_horror_60s.mp4")));
  const trashReset = path.join(home, r.j.trashDir || "");
  const resetFiles = ["scene_09.mp4", "scene_09.mp4.meta.json", "jobs.json", "captions.ass", "roblox_horror_60s.mp4"];
  check("reset chuyển clip/meta/jobs/captions/video cuối vào out/trash", resetFiles.every((f) => fs.existsSync(path.join(trashReset, f))), JSON.stringify(fs.readdirSync(trashReset).sort()));
  check("scenes.json vẫn giữ nguyên sau reset", JSON.parse(fs.readFileSync(path.join(home, "scenes.json"), "utf8")).scenes.map((s) => s.id).join(",") === "3,9");

  r = await api("/api/status");
  check("status sau reset sạch", r.j.clips?.length === 0 && r.j.pending?.length === 0 && r.j.final === false && r.j.stale?.length === 0, JSON.stringify(r.j));
} catch (e) {
  console.error("TEST ERROR:", e);
  failed += 1;
} finally {
  server.kill();
  fs.rmSync(home, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} kiểm tra THẤT BẠI` : "\nTẤT CẢ PASS");
process.exit(failed ? 1 : 0);
