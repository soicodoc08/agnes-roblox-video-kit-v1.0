/**
 * test_ui.mjs — kiểm tra ui_server.mjs trong thư mục tạm (không đụng scenes.json / out thật).
 *  - ui.html parse được như JS hợp lệ
 *  - PUT/GET /api/scenes lưu character và giữ nguyên id cảnh (không đánh số lại)
 *  - PUT /api/scenes từ chối id trùng
 *  - DELETE /api/clip/:id xóa clip + file .part
 *  - POST /api/reset trả 200 và xóa clip/jobs/captions/video cuối
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
for (const f of ["scene_01.mp4", "scene_02.mp4", "scene_02.mp4.part"]) {
  fs.writeFileSync(path.join(clipsDir, f), "dummy");
}
fs.writeFileSync(path.join(outDir, "jobs.json"), JSON.stringify({ jobs: { 1: { videoId: "vid_test" } } }), "utf8");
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
check("ui.html: cảnh báo key lưu localStorage + nút xóa khóa", /không mã hóa/.test(html) && /id="k_clear"/.test(html) && /Xóa khóa đã lưu/.test(html));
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

  let r = await api("/api/scenes");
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

  r = await api("/api/scenes", {
    method: "PUT",
    body: { scenes: [{ id: 3, seconds: 8, prompt: "A" }, { id: 3, seconds: 8, prompt: "B" }] },
  });
  check("PUT /api/scenes từ chối id trùng", r.status === 400, `status=${r.status}`);

  r = await api("/api/clip/2", { method: "DELETE", body: {} });
  check("DELETE /api/clip/2 trả 200", r.status === 200 && r.j.ok === true, `status=${r.status}`);
  check("xóa cả clip và .part của cảnh 2", !fs.existsSync(path.join(clipsDir, "scene_02.mp4")) && !fs.existsSync(path.join(clipsDir, "scene_02.mp4.part")));
  check("không xóa clip cảnh khác", fs.existsSync(path.join(clipsDir, "scene_01.mp4")));

  // Dọn clip mồ côi: chỉ giữ clip của id có trong scenes.json (3, 9).
  for (const f of ["scene_09.mp4", "scene_77.mp4", "scene_77.mp4.part"]) {
    fs.writeFileSync(path.join(clipsDir, f), "dummy");
  }
  r = await api("/api/cleanup", { method: "POST", body: {} });
  check("POST /api/cleanup trả 200", r.status === 200 && r.j.ok === true, `status=${r.status}`);
  check("cleanup xóa clip mồ côi + .part", fs.existsSync(path.join(clipsDir, "scene_09.mp4")) &&
    !fs.existsSync(path.join(clipsDir, "scene_01.mp4")) && !fs.existsSync(path.join(clipsDir, "scene_77.mp4")) &&
    !fs.existsSync(path.join(clipsDir, "scene_77.mp4.part")), JSON.stringify(fs.readdirSync(clipsDir)));
  check("cleanup báo đúng danh sách file đã xóa", JSON.stringify(r.j.removed.sort()) === JSON.stringify(["scene_01.mp4", "scene_77.mp4", "scene_77.mp4.part"]), JSON.stringify(r.j.removed));

  r = await api("/api/reset", { method: "POST", body: {}, ui: false });
  check("request ghi thiếu X-UI bị chặn 403", r.status === 403, `status=${r.status}`);

  r = await api("/api/reset", { method: "POST", body: {} });
  check("POST /api/reset trả 200 (không còn lỗi 500)", r.status === 200 && r.j.ok === true, JSON.stringify(r.j));
  const left = fs.readdirSync(clipsDir);
  check("reset xóa clip còn lại", left.length === 0, JSON.stringify(left));
  check("reset xóa jobs.json, captions.ass, video cuối", !fs.existsSync(path.join(outDir, "jobs.json")) && !fs.existsSync(path.join(outDir, "captions.ass")) && !fs.existsSync(path.join(outDir, "roblox_horror_60s.mp4")));

  r = await api("/api/status");
  check("status sau reset sạch", r.j.clips?.length === 0 && r.j.pending?.length === 0 && r.j.final === false, JSON.stringify(r.j));
} catch (e) {
  console.error("TEST ERROR:", e);
  failed += 1;
} finally {
  server.kill();
  fs.rmSync(home, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} kiểm tra THẤT BẠI` : "\nTẤT CẢ PASS");
process.exit(failed ? 1 : 0);
