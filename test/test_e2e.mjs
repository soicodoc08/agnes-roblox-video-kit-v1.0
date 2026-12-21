/**
 * test_e2e.mjs — E2E giao diện bằng Playwright (Chromium headless) + ui_server thật trong thư mục tạm.
 * Không gọi mạng ngoài: /api/script được mock bằng page.route.
 *
 * Luồng kiểm tra:
 *  - Load scenes.json với id 3, 9 + metadata clip khớp → card hiển thị "đã có clip", không cảnh báo cũ.
 *  - Sửa character → autosave PUT /api/scenes; clip cũ báo "clip cũ — cần tạo lại" + cảnh báo trước khi ghép/tạo.
 *  - Xóa clip cảnh đầu → confirm nêu rõ số clip + out/trash; clip + metadata chuyển vào out/trash, giữ clip cảnh 9.
 *  - Thêm cảnh → id mới = max(id)+1; xóa cảnh mới → tự lưu + sao lưu scenes.json cũ vào out/trash.
 *  - API key mặc định chỉ lưu sessionStorage; tích "Ghi nhớ trên máy này" mới dùng localStorage.
 *  - AI viết kịch bản (mock) nhận character + key; confirm nêu số clip cũ; reset clip cũ + sao lưu scenes.json vào trash.
 *  - Xóa cảnh → tự lưu; không cho xóa cảnh cuối.
 *  - Nút "Dọn clip không dùng" confirm số file + chuyển clip mồ côi vào out/trash.
 *  - Nút Reset confirm số clip/job/video; chuyển clip/jobs/captions/video cuối vào out/trash nhưng giữ scenes.json.
 *  - Nút "Xóa khóa đã lưu" xóa bs_cfg khỏi cả localStorage + sessionStorage và key trong RAM.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { clipMetaFor, clipMetaPath, clipPath, writeJsonAtomicSync } from "../clip_meta.mjs";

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
const trashDir = path.join(outDir, "trash");
fs.mkdirSync(clipsDir, { recursive: true });
for (const id of [3, 9]) {
  fs.writeFileSync(clipPath(clipsDir, id), "dummy");
  writeJsonAtomicSync(clipMetaPath(clipsDir, id), clipMetaFor(fixture.scenes.find((s) => s.id === id), fixture));
}
const readScenes = () => JSON.parse(fs.readFileSync(scenesPath, "utf8"));
function trashFiles(name) {
  const found = [];
  const rec = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) rec(p);
      else if (e.name === name) found.push(path.relative(trashDir, p));
    }
  };
  try {
    if (fs.existsSync(trashDir)) rec(trashDir);
  } catch {}
  return found;
}
const trashHasScenesWith = (pred) =>
  trashFiles("scenes.json").some((rel) => {
    try {
      return pred(JSON.parse(fs.readFileSync(path.join(trashDir, rel), "utf8")));
    } catch {
      return false;
    }
  });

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
  check("load: có metadata khớp → cảnh báo clip cũ ẩn", await page.locator("#staleWarn").isHidden());

  // 1) Autosave character → clip hiện có thành clip cũ (badge + cảnh báo)
  await page.fill("#character", "Nhân vật E2E");
  check("autosave character", await waitUntil(() => readScenes().character === "Nhân vật E2E", 6000));
  const staleShown = await waitUntil(
    () =>
      page.evaluate(() => {
        const b = [...document.querySelectorAll(".sc .bd")];
        const w = document.querySelector("#staleWarn");
        return (
          b.length === 2 &&
          b.every((x) => x.textContent === "clip cũ — cần tạo lại") &&
          document.querySelectorAll(".sc.stale").length === 2 &&
          !!w &&
          !w.hidden &&
          w.textContent.includes("2 clip cũ") &&
          w.textContent.includes("cảnh 1, cảnh 2")
        );
      }),
    8000,
  );
  check("sửa character: cả 2 clip báo 'clip cũ — cần tạo lại' + cảnh báo", staleShown, await page.locator("#staleWarn").textContent());
  const staleTitle = await page.locator(".sc").nth(0).locator(".bd").getAttribute("title");
  check("badge clip cũ có tooltip lý do", /thay đổi/.test(staleTitle || ""), staleTitle || "");

  // 2) Xóa clip cảnh 3 (id 3) → confirm rõ số clip + chuyển vào out/trash
  dialogs.length = 0;
  await page.locator(".sc").nth(0).locator(".dc").click();
  check("xóa clip cảnh 3: confirm nêu rõ 1 clip + out/trash", await waitUntil(() => dialogs.some((m) => /1 clip/.test(m) && /out\/trash/.test(m)), 3000), dialogs.join(" | "));
  const trashed3 = await waitUntil(
    () =>
      !fs.existsSync(clipPath(clipsDir, 3)) &&
      !fs.existsSync(clipMetaPath(clipsDir, 3)) &&
      trashFiles("scene_03.mp4").length > 0 &&
      trashFiles("scene_03.mp4.meta.json").length > 0,
    5000,
  );
  check("xóa clip cảnh 3: clip + metadata chuyển vào out/trash", trashed3, JSON.stringify(trashFiles("scene_03.mp4")));
  await page.waitForFunction(() => document.querySelectorAll(".sc")[0]?.querySelector(".bd")?.textContent === "chưa có clip", null, { timeout: 6000 });
  const badge9 = await page.locator(".sc").nth(1).locator(".bd").textContent();
  check("xóa clip cảnh 3: giữ clip cảnh 9 (vẫn báo cũ)", fs.existsSync(clipPath(clipsDir, 9)) && badge9 === "clip cũ — cần tạo lại", badge9);
  const warnOne = await waitUntil(
    () =>
      page.evaluate(() => {
        const w = document.querySelector("#staleWarn");
        return !!w && !w.hidden && w.textContent.includes("1 clip cũ") && w.textContent.includes("cảnh 2") && !w.textContent.includes("cảnh 1");
      }),
    6000,
  );
  check("cảnh báo 1 clip cũ: đúng cảnh 2 (không lệch số thứ tự)", warnOne, await page.locator("#staleWarn").textContent());

  // 3) Thêm cảnh mới id = max + 1; xóa cảnh mới tự lưu + sao lưu scenes.json cũ vào trash
  await page.click("#add");
  check("thêm cảnh: id mới = 10", (await page.locator(".sc").count()) === 3 && (await page.locator(".sc").nth(2).getAttribute("data-id")) === "10");
  dialogs.length = 0;
  await page.locator(".sc").nth(2).locator(".dl").click();
  check("xóa cảnh mới: confirm nêu không có clip nào để xóa", await waitUntil(() => dialogs.some((m) => /Không có clip nào/.test(m)), 3000), dialogs.join(" | "));
  check("xóa cảnh mới: tự lưu scenes.json", await waitUntil(() => readScenes().scenes.length === 2, 6000));
  check("xóa cảnh mới: giữ character đã sửa", readScenes().character === "Nhân vật E2E" && readScenes().scenes.map((s) => s.id).join(",") === "3,9");
  check("xóa cảnh: bản sao scenes.json cũ được lưu vào out/trash", await waitUntil(() => trashHasScenesWith((j) => j.title === "E2E gốc" && j.scenes?.length === 2), 4000), JSON.stringify(trashFiles("scenes.json")));
  await page.waitForFunction(() => document.querySelectorAll(".sc").length === 2, null, { timeout: 5000 });

  // 4) API key: mặc định sessionStorage; "Ghi nhớ trên máy này" mới dùng localStorage
  await page.click("#setbtn");
  check("cài đặt: mặc định không tích Ghi nhớ", !(await page.locator("#k_remember").isChecked()));
  await page.fill("#k_agnes", "agnes_test_secret");
  await page.fill("#k_llm", "sk_test_secret");
  await page.click("#k_ok");
  let store = await page.evaluate(() => ({ ls: localStorage.getItem("bs_cfg"), ss: sessionStorage.getItem("bs_cfg") }));
  check("lưu key mặc định: KHÔNG ghi localStorage", store.ls === null, String(store.ls));
  let ssCfg = {};
  try {
    ssCfg = JSON.parse(store.ss || "{}");
  } catch {}
  check("lưu key mặc định: chỉ lưu sessionStorage (đủ key)", ssCfg.agnesKey === "agnes_test_secret" && ssCfg.llmKey === "sk_test_secret", store.ss || "null");
  check("chip chuyển sang sẵn sàng", (await page.locator("#ready").getAttribute("class")).includes("ok"));

  await page.click("#setbtn");
  await page.check("#k_remember");
  await page.click("#k_ok");
  store = await page.evaluate(() => ({ ls: localStorage.getItem("bs_cfg"), ss: sessionStorage.getItem("bs_cfg") }));
  check("tích Ghi nhớ: lưu localStorage, bỏ sessionStorage", !!store.ls && JSON.parse(store.ls).agnesKey === "agnes_test_secret" && store.ss === null);
  await page.click("#setbtn");
  check("mở lại cài đặt: Ghi nhớ vẫn được tích", await page.locator("#k_remember").isChecked());
  await page.uncheck("#k_remember");
  await page.click("#k_ok");
  store = await page.evaluate(() => ({ ls: localStorage.getItem("bs_cfg"), ss: sessionStorage.getItem("bs_cfg") }));
  check("bỏ Ghi nhớ: quay lại sessionStorage, xóa localStorage", store.ls === null && !!store.ss && JSON.parse(store.ss).agnesKey === "agnes_test_secret");

  // 5) AI viết kịch bản (mock /api/script) → gửi character, key; confirm số clip; reset clip cũ + sao lưu scenes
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
  check("autosave character AI trước khi viết kịch bản", await waitUntil(() => readScenes().character === "Nhân vật AI", 5000));
  dialogs.length = 0;
  const snapshotsBeforeGen = trashFiles("scenes.json").length;
  await page.click("#gen");
  check("AI kịch bản: confirm nêu rõ 1 clip cũ sẽ vào out/trash", await waitUntil(() => dialogs.some((m) => /Kịch bản hiện tại sẽ bị thay/.test(m) && /1 clip cũ/.test(m) && /out\/trash/.test(m)), 4000), dialogs.join(" | "));
  check(
    "AI kịch bản: request có character + key",
    await waitUntil(() => scriptReq && scriptReq.character === "Nhân vật AI" && scriptReq.provider?.key === "sk_test_secret", 5000),
    JSON.stringify(scriptReq && { character: scriptReq.character, provider: { ...scriptReq.provider, key: "***" } }),
  );
  check("AI kịch bản: lưu title + scenes mới", await waitUntil(() => readScenes().title === "Kịch bản E2E" && readScenes().scenes.map((s) => s.id).join(",") === "1,2", 6000));
  check("AI kịch bản: giữ character trong scenes.json", readScenes().character === "Nhân vật AI", JSON.stringify(readScenes().character));
  check("AI kịch bản: title hiển thị", (await page.locator("#title").textContent()) === "Kịch bản E2E");
  const trashed9 = await waitUntil(
    () =>
      !fs.existsSync(clipPath(clipsDir, 9)) &&
      !fs.existsSync(clipMetaPath(clipsDir, 9)) &&
      trashFiles("scene_09.mp4").length > 0 &&
      trashFiles("scene_09.mp4.meta.json").length > 0,
    6000,
  );
  check("AI kịch bản: reset clip cũ vào out/trash", trashed9, JSON.stringify(trashFiles("scene_09.mp4")));
  check(
    "AI kịch bản: scenes.json cũ được sao lưu vào out/trash",
    await waitUntil(() => trashFiles("scenes.json").length > snapshotsBeforeGen && trashHasScenesWith((j) => j.title === "E2E gốc"), 4000),
    JSON.stringify(trashFiles("scenes.json")),
  );

  // 6) Xóa cảnh thường tự lưu; không cho xóa cảnh cuối
  const snapBeforeDel = trashFiles("scenes.json").length;
  dialogs.length = 0;
  await page.locator(".sc").nth(0).locator(".dl").click();
  check("xóa cảnh 1: confirm nêu không có clip", await waitUntil(() => dialogs.some((m) => /Không có clip nào/.test(m)), 3000), dialogs.join(" | "));
  check("xóa cảnh 1: tự lưu còn id 2", await waitUntil(() => readScenes().scenes.length === 1 && readScenes().scenes[0].id === 2, 6000));
  check(
    "xóa cảnh 1: sao lưu scenes.json (kịch bản AI) vào out/trash",
    await waitUntil(() => trashFiles("scenes.json").length > snapBeforeDel && trashHasScenesWith((j) => j.title === "Kịch bản E2E" && j.scenes?.length === 2), 4000),
    JSON.stringify(trashFiles("scenes.json")),
  );
  await page.waitForFunction(() => document.querySelectorAll(".sc").length === 1, null, { timeout: 5000 });
  dialogs.length = 0;
  await page.locator(".sc").nth(0).locator(".dl").click();
  await page.waitForFunction(() => document.querySelector("#msg")?.textContent === "Cần giữ ít nhất 1 cảnh.", null, { timeout: 4000 });
  check("không xóa cảnh cuối", readScenes().scenes.length === 1 && (await page.locator(".sc").count()) === 1 && dialogs.length === 0, dialogs.join(" | "));

  // 7) Dọn clip không dùng (confirm số file) → chuyển vào out/trash
  const cfgNow = readScenes();
  fs.writeFileSync(clipPath(clipsDir, 2), "dummy");
  writeJsonAtomicSync(clipMetaPath(clipsDir, 2), clipMetaFor(cfgNow.scenes[0], cfgNow));
  fs.writeFileSync(clipPath(clipsDir, 99), "dummy");
  fs.writeFileSync(`${clipPath(clipsDir, 99)}.part`, "dummy");
  writeJsonAtomicSync(clipMetaPath(clipsDir, 99), clipMetaFor(cfgNow.scenes[0], cfgNow));
  dialogs.length = 0;
  await page.click("#clean");
  check("dọn clip không dùng: confirm nêu rõ 3 file + 1 clip + out/trash", await waitUntil(() => dialogs.some((m) => /3 file/.test(m) && /1 clip/.test(m) && /out\/trash/.test(m)), 4000), dialogs.join(" | "));
  const cleaned = await waitUntil(
    () =>
      !fs.existsSync(clipPath(clipsDir, 99)) &&
      !fs.existsSync(`${clipPath(clipsDir, 99)}.part`) &&
      !fs.existsSync(clipMetaPath(clipsDir, 99)) &&
      fs.existsSync(clipPath(clipsDir, 2)) &&
      fs.existsSync(clipMetaPath(clipsDir, 2)),
    6000,
  );
  check("dọn clip: xóa 99 + .part + metadata, giữ 02 + metadata", cleaned, JSON.stringify(fs.readdirSync(clipsDir)));
  check("dọn clip: file chuyển vào out/trash", trashFiles("scene_99.mp4").length > 0 && trashFiles("scene_99.mp4.part").length > 0 && trashFiles("scene_99.mp4.meta.json").length > 0);
  check(
    "dọn clip: thông báo số file + thư mục trash",
    await waitUntil(() => page.evaluate(() => /^Đã chuyển 3 file clip không dùng vào out\/trash\//.test(document.querySelector("#msg")?.textContent || "")), 4000),
    await page.locator("#msg").textContent(),
  );

  // 8) Reset: confirm số clip/job/video; chuyển vào out/trash, giữ scenes.json
  fs.writeFileSync(path.join(outDir, "jobs.json"), JSON.stringify({ jobs: { 2: { videoId: "vid_x", sig: "x", createdAt: Date.now() } } }), "utf8");
  fs.writeFileSync(path.join(outDir, "captions.ass"), "[Script Info]\n", "utf8");
  fs.writeFileSync(path.join(outDir, "roblox_horror_60s.mp4"), "dummy", "utf8");
  await page.click("#save");
  check("lưu kịch bản: status được làm mới (thấy job + video cuối)", await waitUntil(() => page.evaluate(() => document.querySelector("#msg")?.textContent === "Đã lưu kịch bản"), 4000));
  dialogs.length = 0;
  await page.click("#reset");
  check("reset: confirm nêu rõ 1 clip, 1 job, video cuối, out/trash", await waitUntil(() => dialogs.some((m) => /1 clip/.test(m) && /1 job/.test(m) && /video cuối/.test(m) && /out\/trash/.test(m)), 4000), dialogs.join(" | "));
  const resetTrashed = await waitUntil(
    () =>
      !fs.existsSync(clipPath(clipsDir, 2)) &&
      !fs.existsSync(clipMetaPath(clipsDir, 2)) &&
      !fs.existsSync(path.join(outDir, "jobs.json")) &&
      !fs.existsSync(path.join(outDir, "captions.ass")) &&
      !fs.existsSync(path.join(outDir, "roblox_horror_60s.mp4")) &&
      ["scene_02.mp4", "scene_02.mp4.meta.json", "jobs.json", "captions.ass", "roblox_horror_60s.mp4"].every((f) => trashFiles(f).length > 0),
    6000,
  );
  check("reset: clip/meta/jobs/captions/video cuối chuyển vào out/trash", resetTrashed);
  check("reset: giữ scenes.json", readScenes().scenes.length === 1 && readScenes().scenes[0].id === 2);
  check(
    "reset: thông báo có thư mục sao lưu",
    await waitUntil(() => page.evaluate(() => /^Đã reset toàn bộ tiến trình \(đã sao lưu tạm vào out\/trash\//.test(document.querySelector("#msg")?.textContent || "")), 4000),
    await page.locator("#msg").textContent(),
  );

  // 9) Xóa khóa đã lưu khỏi trình duyệt (cả localStorage + sessionStorage + RAM)
  await page.click("#setbtn");
  dialogs.length = 0;
  await page.click("#k_clear");
  check("xóa khóa: confirm + xóa bs_cfg khỏi cả hai storage", await waitUntil(async () => {
    const s = await page.evaluate(() => ({ ls: localStorage.getItem("bs_cfg"), ss: sessionStorage.getItem("bs_cfg") }));
    return s.ls === null && s.ss === null;
  }, 4000) && dialogs.some((m) => /Xóa toàn bộ API key/.test(m)), dialogs.join(" | "));
  check("xóa khóa: chip trở lại thiếu key", !(await page.locator("#ready").getAttribute("class")).includes("ok"));
  check("xóa khóa: input key rỗng", (await page.evaluate(() => document.querySelector("#k_agnes").value)) === "");
  await page.waitForFunction(() => document.querySelector("#msg")?.textContent === "Đã xóa API key khỏi trình duyệt.", null, { timeout: 4000 });
  await page.click("#setbtn");
  check("sau xóa khóa: mở lại cài đặt trống + Ghi nhớ tắt", (await page.inputValue("#k_agnes")) === "" && (await page.inputValue("#k_llm")) === "" && !(await page.locator("#k_remember").isChecked()));
  await page.click("#k_x");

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
