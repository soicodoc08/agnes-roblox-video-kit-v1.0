/**
 * test_make.mjs — kiểm tra agnes.mjs với mock Agnes (không gọi mạng thật, không cần API key thật).
 *  1) Resume: tắt script giữa lúc render → chạy lại phải poll tiếp job cũ, KHÔNG tạo job mới.
 *  2) jobs.json không chứa API key và được dọn sau khi clip tải xong; metadata clip (sig) được ghi cạnh clip, không chứa key.
 *  3) Đổi kịch bản → clip bị coi là cũ: make giữ clip cũ + cảnh báo; --force-stale làm lại; concat cảnh báo clip cũ.
 *  4) Phụ đề: WrapStyle 0, MarginV mặc định 240, caption dạng mảng → nhiều dòng có fade, ffmpeg ghép được.
 * Cần ffmpeg/ffprobe trong PATH cho phần 3.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { jobSig } from "../clip_meta.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AGNES = path.join(HERE, "..", "agnes.mjs");
const MOCK_PORT = 4321;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const KEY = "agnes_test_key";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
  if (!cond) failed += 1;
}
async function waitHealth(url, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      if ((await fetch(url)).ok) return true;
    } catch {}
    await sleep(150);
  }
  return false;
}
const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agnes-make-test-"));
const outDir = path.join(tmp, "out");
const clip = path.join(outDir, "clips", "scene_01.mp4");
const metaFile = path.join(outDir, "clips", "scene_01.mp4.meta.json");
const jobsFile = path.join(outDir, "jobs.json");
const scenesFile = path.join(tmp, "scenes.json");
const scene1 = { id: 1, seconds: 8, caption: ["Dòng {một}", "Dòng hai"], prompt: "test prompt for resume" };
const cfg0 = {
  character: "Teenage Roblox avatar, gray hoodie",
  model: "agnes-video-2.5-flash",
  size: "720P",
  aspectRatio: "9:16",
  scenes: [scene1],
};
fs.writeFileSync(scenesFile, JSON.stringify(cfg0, null, 2), "utf8");
const writeScenes = (prompt) => {
  const sc = { ...scene1, prompt };
  const cfg = { ...cfg0, scenes: [sc] };
  fs.writeFileSync(scenesFile, JSON.stringify(cfg, null, 2), "utf8");
  return { sc, cfg };
};

// Job không bao giờ xong cho tới khi test đổi cấu hình (--complete-after rất lớn).
const mock = spawn(process.execPath, [path.join(HERE, "mock_agnes.mjs"), "--port", String(MOCK_PORT), "--complete-after", "999999"], {
  stdio: "ignore",
});
const baseArgs = [AGNES, "make", "--scenes", scenesFile, "--out-dir", outDir, "--key", KEY, "--base-url", MOCK, "--poll-ms", "100"];

try {
  check("mock lên", await waitHealth(`${MOCK}/health`));

  // --- dry-run không tạo gì ---
  let r = spawnSync(process.execPath, [AGNES, "make", "--dry-run", "--scenes", scenesFile, "--out-dir", outDir], { encoding: "utf8" });
  check("dry-run chạy được, in caption dạng mảng", r.status === 0 && r.stdout.includes("Dòng {một} / Dòng hai"), `exit=${r.status}`);
  check("dry-run chèn character vào prompt mọi cảnh", r.status === 0 && r.stdout.includes("Teenage Roblox avatar, gray hoodie\ntest prompt for resume"), `exit=${r.status}`);
  check("dry-run không tạo jobs.json", !fs.existsSync(jobsFile));

  // --- Lần 1: tạo job rồi bị tắt đột ngột giữa lúc render ---
  const p1 = spawn(process.execPath, baseArgs, { stdio: "ignore" });
  const exited = new Promise((res) => p1.once("exit", res));
  let saved = null;
  for (let i = 0; i < 100 && !saved; i++) {
    await sleep(100);
    saved = readJson(jobsFile)?.jobs?.["1"] || null;
  }
  check("jobs.json được ghi ngay khi tạo job", !!saved && saved.videoId === "vid_abc123", JSON.stringify(saved));
  p1.kill("SIGKILL");
  await exited;
  check("clip chưa có (script bị tắt giữa chừng)", !fs.existsSync(clip));
  check("jobs.json KHÔNG chứa API key", !fs.readFileSync(jobsFile, "utf8").includes(KEY));
  let cnt = await (await fetch(`${MOCK}/_count`)).json();
  check("Agnes mới nhận 1 job", cnt.creates === 1, `creates=${cnt.creates}`);

  // --- Lần 2: job xong ở phía Agnes → chạy lại phải tiếp tục job cũ ---
  await fetch(`${MOCK}/_config?complete_after=1`);
  r = spawnSync(process.execPath, baseArgs, { encoding: "utf8", timeout: 60000 });
  check("chạy lại: exit 0", r.status === 0, `exit=${r.status} ${r.stderr.slice(-300)}`);
  check("chạy lại: log 'tiếp tục job'", r.stdout.includes("tiếp tục job vid_abc123"));
  cnt = await (await fetch(`${MOCK}/_count`)).json();
  check("chạy lại: KHÔNG tạo job mới (vẫn 1 job)", cnt.creates === 1, `creates=${cnt.creates}`);
  check("clip đã tải về", fs.existsSync(clip) && fs.statSync(clip).size > 10000, fs.existsSync(clip) ? `${fs.statSync(clip).size} bytes` : "thiếu");
  check("jobs.json được dọn sau khi tải xong", !fs.existsSync(jobsFile));
  let meta = readJson(metaFile);
  check("metadata clip được ghi cạnh clip (v1 + đúng sig)", !!meta && meta.v === 1 && meta.sig === jobSig(scene1, cfg0), JSON.stringify(meta));
  check("metadata clip KHÔNG chứa API key", !fs.readFileSync(metaFile, "utf8").includes(KEY));

  // --- Lần 3: clip đã có + metadata khớp → bỏ qua, vẫn không gọi Agnes ---
  r = spawnSync(process.execPath, baseArgs, { encoding: "utf8", timeout: 30000 });
  cnt = await (await fetch(`${MOCK}/_count`)).json();
  check("lần 3: bỏ qua clip đã có", r.status === 0 && r.stdout.includes("đã có, bỏ qua") && cnt.creates === 1);

  // --- Lần 4: đổi kịch bản → clip bị coi là cũ; không tự tốn quota, chỉ cảnh báo ---
  let ch = writeScenes("test prompt changed");
  r = spawnSync(process.execPath, baseArgs, { encoding: "utf8", timeout: 30000 });
  cnt = await (await fetch(`${MOCK}/_count`)).json();
  check("đổi kịch bản: make không --force vẫn giữ clip cũ + cảnh báo", r.status === 0 && r.stdout.includes("đã có clip nhưng khác kịch bản/cài đặt") && r.stdout.includes("giữ clip cũ") && cnt.creates === 1, r.stdout.slice(-400));
  check("đổi kịch bản: metadata cũ chưa bị thay", readJson(metaFile)?.sig === jobSig(scene1, cfg0));

  // --- Lần 5: --force-stale làm lại đúng clip cũ và cập nhật metadata ---
  r = spawnSync(process.execPath, [...baseArgs, "--force-stale"], { encoding: "utf8", timeout: 60000 });
  cnt = await (await fetch(`${MOCK}/_count`)).json();
  meta = readJson(metaFile);
  check("--force-stale: chạy lại clip cũ (tạo job mới)", r.status === 0 && cnt.creates === 2 && r.stdout.includes("xong"), `exit=${r.status} creates=${cnt.creates} ${r.stderr.slice(-200)}`);
  check("--force-stale: metadata cập nhật theo kịch bản mới", !!meta && meta.sig === jobSig(ch.sc, ch.cfg), JSON.stringify(meta));
  check("--force-stale: jobs.json vẫn được dọn", !fs.existsSync(jobsFile));

  // --- Đổi kịch bản lần nữa rồi concat: CLI cảnh báo clip cũ trước khi ghép ---
  writeScenes("test prompt after concat change");

  // --- Phụ đề + ghép (cần ffmpeg) ---
  const outFile = path.join(outDir, "final.mp4");
  r = spawnSync(
    process.execPath,
    [AGNES, "concat", "--burn-captions", "--scenes", scenesFile, "--out-dir", outDir, "--out-file", outFile, "--font", "DejaVu Sans"],
    { encoding: "utf8", timeout: 120000 }
  );
  check("concat --burn-captions chạy được", r.status === 0 && fs.existsSync(outFile), `exit=${r.status} ${String(r.stderr).slice(-300)}`);
  check("concat cảnh báo clip cũ trước khi ghép", r.stdout.includes("cảnh báo: clip cảnh 1 cũ"), r.stdout.slice(0, 400));

  const ass = fs.readFileSync(path.join(outDir, "captions.ass"), "utf8");
  check("phụ đề: WrapStyle 0 (tự xuống dòng)", /^WrapStyle: 0$/m.test(ass));
  check("phụ đề: MarginV mặc định 240", /^Style: Cap,[^\n]*,2,36,36,240,1$/m.test(ass));
  const dialogues = ass.split("\n").filter((l) => l.startsWith("Dialogue:"));
  check("caption dạng mảng → 2 dòng hiện lần lượt", dialogues.length === 2, `${dialogues.length} dòng`);
  check("mỗi dòng có hiệu ứng fade", dialogues.every((l) => l.includes("\\fad(")));
  check("ASS bỏ ngoặc nhọn trong caption (không bị hiểu là override tag)", dialogues.every((l) => !l.includes("{một}")) && dialogues.some((l) => l.includes("Dòng một")));
  const times = dialogues.map((l) => l.split(",").slice(1, 3));
  check("dòng 2 bắt đầu khi dòng 1 kết thúc", times.length === 2 && times[0][1] === times[1][0], JSON.stringify(times));

  r = spawnSync(process.execPath, [AGNES, "concat", "--burn-captions", "--caption-margin", "300", "--scenes", scenesFile, "--out-dir", outDir, "--out-file", outFile, "--font", "DejaVu Sans"], {
    encoding: "utf8",
    timeout: 120000,
  });
  const ass2 = fs.readFileSync(path.join(outDir, "captions.ass"), "utf8");
  check("--caption-margin 300 được áp dụng", r.status === 0 && /^Style: Cap,[^\n]*,2,36,36,300,1$/m.test(ass2));

  const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", outFile], { encoding: "utf8" });
  check("video cuối có thời lượng hợp lệ", Number(probe.stdout) > 1, probe.stdout.trim());
} catch (e) {
  console.error("TEST ERROR:", e);
  failed += 1;
} finally {
  mock.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} kiểm tra THẤT BẠI` : "\nTẤT CẢ PASS");
process.exit(failed ? 1 : 0);
