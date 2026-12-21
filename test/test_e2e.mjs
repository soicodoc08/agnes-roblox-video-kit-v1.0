/**
 * test_e2e.mjs — E2E giao diện bằng Playwright (Chromium headless) + ui_server thật trong thư mục tạm.
 * Không gọi mạng ngoài: /api/script được mock bằng page.route.
 *
 * Luồng kiểm tra:
 *  - Load scenes.json với id 3, 9 → card hiển thị đúng clip theo id.
 *  - Sửa character → autosave PUT /api/scenes (trim).
 *  - Xóa clip cảnh đầu → xóa đúng file scene_03.mp4, giữ scene_09.mp4.
 *  - Thêm cảnh → id mới = max(id)+1; xóa cảnh mới → tự lưu.
 *  - Lưu API key vào localStorage; AI viết kịch bản (mock) nhận character + key, reset clip cũ.
 *  - Xóa cảnh → tự lưu + dọn clip mồ côi; không cho xóa cảnh cuối.
 *  - Nút "Dọn clip không dùng" xóa đúng clip mồ côi.
 *  - Nút Reset xóa clip/jobs/video nhưng giữ scenes.json.
 *  - Nút "Xóa khóa đã lưu" xóa bs_cfg khỏi localStorage và key trong RAM.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
  if (!cond) failed += 1;
}

async function waitUntil(fn, ms = 8000, step = 100) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      if (await fn()) return true;
    } catch {}
    await sleep(step);
  }
  return false;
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

const home = fs.mkdtempSync(path.join(os.tmpdir(), "agnes-e2e-test-"));
for (const f of ["ui.html", "agnes.mjs"]) fs.copyFileSync(path.join(ROOT, f), path.join(home, f));
const scenesPath = path.join(home, "scenes.json");
const fixture = {
  title: "E2E gốc",
  model: "agnes-video-2.5-flash",
  size: "720P",
  aspectRatio: "9:16",
  fps: 24,
  character: "Nhân vật ban đầu",
  scenes: [
    { id: 3, seconds: 8, caption: ["Cảnh A"], prompt: "Prompt A" },
    { id: 9, seconds: 8, caption: ["Cảnh B"], prompt: "Prompt B" },
  ],
};
fs.writeFileSync(scenesPath, JSON.stringify(fixture, null, 2), "utf8");
const outDir = path.join(home, "out");
const clipsDir = path.join(outDir, "clips");
fs.mkdirSync(clipsDir, { recursive: true });
fs.writeFileSync(path.join(clipsDir, "scene_03.mp4"), "dummy");
fs.writeFileSync(path.join(clipsDir, "scene_09.mp4"), "dummy");
const readScenes = () => JSON.parse(fs.readFileSync(scenesPath, "utf8"));

const port = await freePort();
const BASE = `http://127.0.0.1:${port}`;
let server;
let browser;

try {
  server = spawn(process.execPath, [path.join(ROOT, "ui_server.mjs")], {
    env: { ...process.env, AGNES_HOME: home, UI_PORT: String(port) },
    stdio: "ignore",
  });
  const up = await waitUntil(async () => (await fetch(`${BASE}/api/status`)).ok, 8000);
  check("ui_server lên", up);
  if (!up) throw new Error("ui_server không lên");

  browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const context = await browser.newContext();
  const page = await context.newPage();
  const pageErrors = [];
  const dialogs = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("dialog", (d) => {
    dialogs.push(d.message());
    d.accept().catch(() => {});
  });

  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    () => document.querySelectorAll(".sc").length === 2 && document.querySelectorAll(".sc .bd.ok").length === 2,
    null,
    { timeout: 10000 },
  );

  check("load: 2 cảnh", (await page.locator(".sc").count()) === 2);
  check("load: character hiển thị đúng", (await page.inputValue("#character")) === "Nhân vật ban đầu");
  const src0 = await page.locator(".sc").nth(0).locator("video").getAttribute("src");
  const src1 = await page.locator(".sc").nth(1).locator("video").getAttribute("src");
  check("load: clip gắn theo id cảnh (3, 9) không theo vị trí", /scene_03\.mp4/.test(src0 || "") && /scene_09\.mp4/.test(src1 || ""), `${src0} | ${src1}`);

  // 1) Autosave character
  await page.fill("#character", "Nhân vật E2E");
  check("autosave character", await waitUntil(() => readScenes().character === "Nhân vật E2E", 6000));

  // 2) Xóa clip cảnh đầu (id 3)
  await page.locator(".sc").nth(0).locator(".dc").click();
  check("xóa clip cảnh 3: file bị xóa", await waitUntil(() => !fs.existsSync(path.join(clipsDir, "scene_03.mp4")), 5000));
  await page.waitForFunction(() => document.querySelectorAll(".sc")[0]?.querySelector(".bd")?.textContent === "chưa có clip", null, { timeout: 6000 });
  check("xóa clip cảnh 3: giữ clip cảnh 9", fs.existsSync(path.join(clipsDir, "scene_09.mp4")) && (await page.locator(".sc").nth(1).locator(".bd").textContent()) === "đã có clip");

  // 3) Thêm cảnh mới id = max + 1; xóa cảnh mới tự lưu
  await page.click("#add");
  check("thêm cảnh: id mới = 10", (await page.locator(".sc").count()) === 3 && (await page.locator(".sc").nth(2).getAttribute("data-id")) === "10");
  await page.locator(".sc").nth(2).locator(".dl").click();
  check("xóa cảnh mới: tự lưu scenes.json", await waitUntil(() => readScenes().scenes.length === 2, 6000));
  check("xóa cảnh mới: giữ character đã sửa", readScenes().character === "Nhân vật E2E" && readScenes().scenes.map((s) => s.id).join(",") === "3,9");
  await page.waitForFunction(() => document.querySelectorAll(".sc").length === 2, null, { timeout: 5000 });

  // 4) Lưu API key vào localStorage
  await page.click("#setbtn");
  await page.fill("#k_agnes", "agnes_test_secret");
  await page.fill("#k_llm", "sk_test_secret");
  await page.click("#k_ok");
  const cfgLs = await page.evaluate(() => JSON.parse(localStorage.getItem("bs_cfg") || "{}"));
  check("lưu key vào localStorage", cfgLs.agnesKey === "agnes_test_secret" && cfgLs.llmKey === "sk_test_secret");
  check("chip chuyển sang sẵn sàng", (await page.locator("#ready").getAttribute("class")).includes("ok"));

  // 5) AI viết kịch bản (mock /api/script) → gửi character, key; reset clip cũ
  let scriptReq = null;
  await page.route("**/api/script", async (route) => {
    scriptReq = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        title: "Kịch bản E2E",
        scenes: [
          { id: 1, seconds: 8, caption: ["Cảnh 1"], prompt: "Prompt AI 1" },
          { id: 2, seconds: 8, caption: ["Cảnh 2"], prompt: "Prompt AI 2" },
        ],
      }),
    });
  });
  await page.fill("#idea", "Ý tưởng E2E");
  await page.fill("#character", "Nhân vật AI");
  await page.click("#gen");
  check("AI kịch bản: request có character + key", await waitUntil(() => scriptReq && scriptReq.character === "Nhân vật AI" && scriptReq.provider?.key === "sk_test_secret", 5000), JSON.stringify(scriptReq && { character: scriptReq.character, provider: { ...scriptReq.provider, key: "***" } }));
  check("AI kịch bản: lưu title + scenes mới", await waitUntil(() => readScenes().title === "Kịch bản E2E" && readScenes().scenes.map((s) => s.id).join(",") === "1,2", 6000));
  check("AI kịch bản: giữ character trong scenes.json", readScenes().character === "Nhân vật AI", JSON.stringify(readScenes().character));
  check("AI kịch bản: reset clip cũ", !fs.existsSync(path.join(clipsDir, "scene_09.mp4")) && (await page.locator("#title").textContent()) === "Kịch bản E2E");

  // 6) Xóa cảnh thường tự lưu; không cho xóa cảnh cuối
  await page.locator(".sc").nth(0).locator(".dl").click();
  check("xóa cảnh 1: tự lưu còn id 2", await waitUntil(() => readScenes().scenes.length === 1 && readScenes().scenes[0].id === 2, 6000));
  await page.waitForFunction(() => document.querySelectorAll(".sc").length === 1, null, { timeout: 5000 });
  await page.locator(".sc").nth(0).locator(".dl").click();
  await page.waitForFunction(() => document.querySelector("#msg")?.textContent === "Cần giữ ít nhất 1 cảnh.", null, { timeout: 4000 });
  check("không xóa cảnh cuối", readScenes().scenes.length === 1 && (await page.locator(".sc").count()) === 1);

  // 7) Dọn clip không dùng
  fs.writeFileSync(path.join(clipsDir, "scene_02.mp4"), "dummy");
  fs.writeFileSync(path.join(clipsDir, "scene_99.mp4"), "dummy");
  fs.writeFileSync(path.join(clipsDir, "scene_99.mp4.part"), "dummy");
  await page.click("#clean");
  check("dọn clip không dùng: xóa 99 + giữ 02", await waitUntil(() => !fs.existsSync(path.join(clipsDir, "scene_99.mp4")) && !fs.existsSync(path.join(clipsDir, "scene_99.mp4.part")) && fs.existsSync(path.join(clipsDir, "scene_02.mp4")), 6000));
  await page.waitForFunction(() => document.querySelector("#msg")?.textContent === "Đã xóa 2 file clip không dùng.", null, { timeout: 4000 });

  // 8) Reset
  await page.click("#reset");
  check("reset: xóa clip + giữ scenes.json", await waitUntil(() => !fs.existsSync(path.join(clipsDir, "scene_02.mp4")) && readScenes().scenes.length === 1, 6000));
  await page.waitForFunction(() => document.querySelector("#msg")?.textContent === "Đã reset toàn bộ tiến trình.", null, { timeout: 4000 });

  // 9) Xóa khóa đã lưu khỏi trình duyệt
  await page.click("#setbtn");
  await page.click("#k_clear");
  check("xóa khóa: localStorage bs_cfg bị xóa", await waitUntil(() => page.evaluate(() => localStorage.getItem("bs_cfg") === null).then(Boolean), 4000));
  check("xóa khóa: chip trở lại thiếu key", !(await page.locator("#ready").getAttribute("class")).includes("ok"));
  check("xóa khóa: input key rỗng", (await page.evaluate(() => document.querySelector("#k_agnes").value)) === "");
  await page.waitForFunction(() => document.querySelector("#msg")?.textContent === "Đã xóa API key khỏi trình duyệt.", null, { timeout: 4000 });

  check("không có lỗi JS trên trang", pageErrors.length === 0, pageErrors.join(" | ").slice(0, 300));
} catch (e) {
  console.error("TEST ERROR:", e);
  failed += 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server) server.kill();
  fs.rmSync(home, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} kiểm tra THẤT BẠI` : "\nTẤT CẢ PASS");
process.exit(failed ? 1 : 0);
