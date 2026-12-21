/**
 * test_make.mjs — kiểm tra agnes.mjs với mock Agnes (không gọi mạng thật, không cần API key thật).
 *  1) Resume: tắt script giữa lúc render → chạy lại phải poll tiếp job cũ, KHÔNG tạo job mới.
 *  2) jobs.json không chứa API key và được dọn sau khi clip tải xong.
 *  3) Phụ đề: WrapStyle 0, MarginV mặc định 240, caption dạng mảng → nhiều dòng có fade, ffmpeg ghép được.
 * Cần ffmpeg/ffprobe trong PATH cho phần 3.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
const jobsFile = path.join(outDir, "jobs.json");
const scenesFile = path.join(tmp, "scenes.json");
fs.writeFileSync(
  scenesFile,
  JSON.stringify({
    character: "Teenage Roblox avatar, gray hoodie",
    scenes: [{ id: 1, seconds: 8, caption: ["Dòng {một}", "Dòng hai"], prompt: "test prompt for resume" }],
  })
);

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

  // --- Lần 3: clip đã có → bỏ qua, vẫn không gọi Agnes ---
  r = spawnSync(process.execPath, baseArgs, { encoding: "utf8", timeout: 30000 });
  cnt = await (await fetch(`${MOCK}/_count`)).json();
  check("lần 3: bỏ qua clip đã có", r.status === 0 && r.stdout.includes("đã có, bỏ qua") && cnt.creates === 1);

  // --- Phụ đề + ghép (cần ffmpeg) ---
  const outFile = path.join(outDir, "final.mp4");
  r = spawnSync(
    process.execPath,
    [AGNES, "concat", "--burn-captions", "--scenes", scenesFile, "--out-dir", outDir, "--out-file", outFile, "--font", "DejaVu Sans"],
    { encoding: "utf8", timeout: 120000 }
  );
  check("concat --burn-captions chạy được", r.status === 0 && fs.existsSync(outFile), `exit=${r.status} ${String(r.stderr).slice(-300)}`);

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
