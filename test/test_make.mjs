/**
 * test_make.mjs — kiểm tra agnes.mjs với mock Agnes (không gọi mạng thật, không cần API key thật).
 *  1) Resume: tắt script giữa lúc render → chạy lại phải poll tiếp job cũ, KHÔNG tạo job mới.
 *  2) jobs.json không chứa API key và được dọn sau khi clip tải xong.
 *  3) Phụ đề: WrapStyle 0, MarginV mặc định 240, caption dạng mảng → nhiều dòng có fade, ffmpeg ghép được;
 *     --caption-margin sai giá trị → mặc định 240.
 *  4) Timeout: poll bị treo → thử lại; tạo job bị treo → báo lỗi nhanh và KHÔNG tự tạo lại (tránh job trùng).
 *  5) Phiên bản clip: --force giữ bản cũ trong takes/, lệnh takes / restore, --keep-takes.
 *  6) Lệnh check: clip tốt / đen / đứng hình / hỏng. Clip tải về bị hỏng bị loại, job được giữ để tải lại.
 * Cần ffmpeg/ffprobe trong PATH cho phần 3, 5, 6.
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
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
// spawnSync chặn event loop nhiều giây; trong lúc đó mock đóng socket keep-alive đã nhàn rỗi, rồi fetch kế tiếp
// dùng lại đúng socket chết đó ("other side closed"). Mọi request tới mock ở đây đều là GET idempotent
// (/health, /_count, /_config đặt giá trị tuyệt đối) nên thử lại là an toàn.
async function mfetch(url) {
  for (let i = 0; ; i++) {
    try {
      return await fetch(url);
    } catch (e) {
      if (i >= 3) throw e;
      await sleep(50);
    }
  }
}
let failed = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
  if (!cond) failed += 1;
}
async function waitHealth(url, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      if ((await mfetch(url)).ok) return true;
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

const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
// Tạo clip thử bằng ffmpeg lavfi, vd. mk(file, "color=c=black:s=360x640:r=24:d=4")
const mk = (file, spec) =>
  spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", spec, "-c:v", "libx264", "-pix_fmt", "yuv420p", file], { encoding: "utf8" });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agnes-make-test-"));
const outDir = path.join(tmp, "out");
const clip = path.join(outDir, "clips", "scene_01.mp4");
const jobsFile = path.join(outDir, "jobs.json");
const scenesFile = path.join(tmp, "scenes.json");
fs.writeFileSync(
  scenesFile,
  JSON.stringify({
    scenes: [{ id: 1, seconds: 8, caption: ["Dòng một", "Dòng hai"], prompt: "test prompt for resume" }],
  })
);

// Job không bao giờ xong cho tới khi test đổi cấu hình (--complete-after rất lớn).
const mock = spawn(process.execPath, [path.join(HERE, "mock_agnes.mjs"), "--port", String(MOCK_PORT), "--complete-after", "999999"], {
  stdio: "ignore",
});
const baseArgs = [AGNES, "make", "--scenes", scenesFile, "--out-dir", outDir, "--key", KEY, "--base-url", MOCK, "--poll-ms", "100", "--request-timeout", "500"];

try {
  check("mock lên", await waitHealth(`${MOCK}/health`));

  // --- dry-run không tạo gì ---
  let r = spawnSync(process.execPath, [AGNES, "make", "--dry-run", "--scenes", scenesFile, "--out-dir", outDir], { encoding: "utf8" });
  check("dry-run chạy được, in caption dạng mảng", r.status === 0 && r.stdout.includes("Dòng một / Dòng hai"), `exit=${r.status}`);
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
  let cnt = await (await mfetch(`${MOCK}/_count`)).json();
  check("Agnes mới nhận 1 job", cnt.creates === 1, `creates=${cnt.creates}`);

  // --- Lần 2: job xong ở phía Agnes → chạy lại phải tiếp tục job cũ ---
  // poll_hang=1: lần poll đầu tiên bị treo → phải timeout (500ms), thử lại, rồi hoàn tất.
  await mfetch(`${MOCK}/_config?complete_after=1&poll_hang=1`);
  r = spawnSync(process.execPath, baseArgs, { encoding: "utf8", timeout: 60000 });
  check("chạy lại: exit 0", r.status === 0, `exit=${r.status} ${r.stderr.slice(-300)}`);
  check("chạy lại: log 'tiếp tục job'", r.stdout.includes("tiếp tục job vid_abc123"));
  check("chạy lại: poll bị treo → timeout → tự thử lại, không bỏ cuộc", r.stdout.includes("poll lỗi"));
  cnt = await (await mfetch(`${MOCK}/_count`)).json();
  check("chạy lại: KHÔNG tạo job mới (vẫn 1 job)", cnt.creates === 1, `creates=${cnt.creates}`);
  check("clip đã tải về", fs.existsSync(clip) && fs.statSync(clip).size > 10000, fs.existsSync(clip) ? `${fs.statSync(clip).size} bytes` : "thiếu");
  check("jobs.json được dọn sau khi tải xong", !fs.existsSync(jobsFile));

  // --- Lần 3: clip đã có → bỏ qua, vẫn không gọi Agnes ---
  r = spawnSync(process.execPath, baseArgs, { encoding: "utf8", timeout: 30000 });
  cnt = await (await mfetch(`${MOCK}/_count`)).json();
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

  r = spawnSync(process.execPath, [AGNES, "concat", "--burn-captions", "--caption-margin", "abc", "--scenes", scenesFile, "--out-dir", outDir, "--out-file", outFile, "--font", "DejaVu Sans"], {
    encoding: "utf8",
    timeout: 120000,
  });
  const ass3 = fs.readFileSync(path.join(outDir, "captions.ass"), "utf8");
  check("--caption-margin sai giá trị → về mặc định 240", r.status === 0 && /^Style: Cap,[^\n]*,2,36,36,240,1$/m.test(ass3));

  // ---------- Phiên bản clip ----------
  console.log("\n-- phiên bản clip --");
  const takesDirT = path.join(outDir, "clips", "takes");
  const take = (n) => path.join(takesDirT, `scene_01.t${n}.mp4`);
  const sampleHash = sha(clip);
  const distinct = path.join(tmp, "distinct.mp4");
  check("tạo được clip thử bằng ffmpeg", mk(distinct, "testsrc2=s=360x640:r=24:d=2").status === 0 && fs.existsSync(distinct));
  fs.copyFileSync(distinct, clip); // clip hiện tại khác bản mock sẽ trả về → phân biệt được bản cũ / bản mới
  const distinctHash = sha(clip);

  r = spawnSync(process.execPath, [...baseArgs, "--force"], { encoding: "utf8", timeout: 60000 });
  check("--force: làm lại clip thành công", r.status === 0 && r.stdout.includes("xong →"), `exit=${r.status} ${r.stderr.slice(-200)}`);
  check("--force: bản cũ được giữ ở takes/scene_01.t1.mp4", fs.existsSync(take(1)) && sha(take(1)) === distinctHash);
  check("--force: clip hiện tại là bản mới", sha(clip) === sampleHash);
  check("--force: log hướng dẫn restore", r.stdout.includes("restore --only 1"));

  const cli = (...a) => spawnSync(process.execPath, [AGNES, ...a, "--scenes", scenesFile, "--out-dir", outDir], { encoding: "utf8", timeout: 60000 });
  r = cli("takes");
  check("takes: liệt kê t1", r.status === 0 && r.stdout.includes("scene 1: 1 bản cũ → t1"), r.stdout.slice(-200));

  r = cli("restore", "--only", "1");
  check("restore: bản hiện tại quay về bản cũ", r.status === 0 && sha(clip) === distinctHash, `exit=${r.status} ${r.stderr.slice(-200)}`);
  check("restore: bản vừa bỏ được cất thành t2, t1 đã dùng", fs.existsSync(take(2)) && sha(take(2)) === sampleHash && !fs.existsSync(take(1)));

  r = cli("restore", "--only", "1", "--take", "9");
  check("restore: take không tồn tại → lỗi rõ ràng", r.status !== 0 && `${r.stdout}${r.stderr}`.includes("không có bản cũ t9"));
  r = cli("restore");
  check("restore: thiếu --only → lỗi", r.status !== 0 && `${r.stdout}${r.stderr}`.includes("restore cần đúng 1 cảnh"));

  // Giữ tối đa N bản: forced run mặc định thêm t3; --keep-takes 1 thì chỉ còn bản mới nhất.
  spawnSync(process.execPath, [...baseArgs, "--force"], { encoding: "utf8", timeout: 60000 });
  check("mặc định giữ nhiều bản (t2, t3)", fs.existsSync(take(2)) && fs.existsSync(take(3)));
  spawnSync(process.execPath, [...baseArgs, "--force", "--keep-takes", "1"], { encoding: "utf8", timeout: 60000 });
  check("--keep-takes 1 → chỉ còn bản cũ mới nhất", JSON.stringify(fs.readdirSync(takesDirT)) === JSON.stringify(["scene_01.t4.mp4"]), JSON.stringify(fs.readdirSync(takesDirT)));
  spawnSync(process.execPath, [...baseArgs, "--force", "--keep-takes", "0"], { encoding: "utf8", timeout: 60000 });
  check("--keep-takes 0 → không giữ thêm bản cũ nào (như trước đây)", JSON.stringify(fs.readdirSync(takesDirT)) === JSON.stringify(["scene_01.t4.mp4"]));

  // ---------- Lệnh check ----------
  console.log("\n-- kiểm tra clip --");
  const chkDir = path.join(tmp, "chk");
  fs.mkdirSync(chkDir, { recursive: true });
  const chkScenes = path.join(tmp, "chk_scenes.json");
  fs.writeFileSync(chkScenes, JSON.stringify({ scenes: [1, 2, 3, 4, 5].map((id) => ({ id, seconds: 4, caption: "", prompt: `p${id}` })) }));
  const made = [
    mk(path.join(chkDir, "scene_01.mp4"), "testsrc2=s=360x640:r=24:d=4"), // có chuyển động
    mk(path.join(chkDir, "scene_02.mp4"), "color=c=black:s=360x640:r=24:d=4"), // toàn đen
    mk(path.join(chkDir, "scene_03.mp4"), "color=c=red:s=360x640:r=24:d=4"), // hình tĩnh
  ];
  check("tạo clip thử bằng ffmpeg (tốt / đen / tĩnh)", made.every((m) => m.status === 0), made.map((m) => m.stderr).join("").slice(0, 200));
  fs.writeFileSync(path.join(chkDir, "scene_04.mp4"), Buffer.alloc(20000, 0x78)); // rác, không phải mp4; scene 5 cố ý không có file
  const chk = (...extra) =>
    spawnSync(process.execPath, [AGNES, "check", "--scenes", chkScenes, "--clips-dir", chkDir, "--out-dir", path.join(tmp, "chk_out"), ...extra], {
      encoding: "utf8",
      timeout: 60000,
    });
  r = chk("--only", "1,2,3");
  check("check: cảnh báo không làm lệnh thất bại (exit 0)", r.status === 0, `exit=${r.status} ${r.stderr.slice(-200)}`);
  check("check: clip có chuyển động → OK", /scene 1:.*OK/.test(r.stdout), r.stdout.split("\n").find((l) => l.includes("scene 1:")));
  check("check: clip toàn đen → cảnh báo khung đen", /scene 2:.*khung đen/.test(r.stdout), r.stdout.split("\n").find((l) => l.includes("scene 2:")));
  check("check: clip tĩnh → cảnh báo đứng hình", /scene 3:.*đứng hình/.test(r.stdout), r.stdout.split("\n").find((l) => l.includes("scene 3:")));
  r = chk("--only", "4");
  check("check: file hỏng → ✗ và exit 1", r.status === 1 && /scene 4: ✗/.test(r.stdout), `exit=${r.status}`);
  r = chk("--only", "5");
  check("check: thiếu clip → ✗ và exit 1", r.status === 1 && /scene 5: ✗ thiếu clip/.test(r.stdout), `exit=${r.status}`);

  // ---------- Clip tải về bị hỏng ----------
  console.log("\n-- clip tải về bị hỏng --");
  const outDir3 = path.join(tmp, "out3");
  const clip3 = path.join(outDir3, "clips", "scene_01.mp4");
  const args3 = [AGNES, "make", "--scenes", scenesFile, "--out-dir", outDir3, "--key", KEY, "--base-url", MOCK, "--poll-ms", "100", "--request-timeout", "500"];
  await mfetch(`${MOCK}/_config?complete_after=1&corrupt=1`);
  const before = (await (await mfetch(`${MOCK}/_count`)).json()).creates;
  r = spawnSync(process.execPath, args3, { encoding: "utf8", timeout: 60000 });
  check("hỏng: make báo lỗi rõ ràng", r.status !== 0 && `${r.stdout}${r.stderr}`.includes("bị hỏng"), `exit=${r.status}`);
  check("hỏng: không để lại clip hay file .part", !fs.existsSync(clip3) && !fs.existsSync(`${clip3}.part`));
  check("hỏng: job vẫn được giữ trong jobs.json", !!readJson(path.join(outDir3, "jobs.json"))?.jobs?.["1"]);
  r = spawnSync(process.execPath, args3, { encoding: "utf8", timeout: 60000 });
  const after = (await (await mfetch(`${MOCK}/_count`)).json()).creates;
  check("hỏng: chạy lại tải lại từ job cũ, không tạo job mới", r.status === 0 && r.stdout.includes("tiếp tục job") && after === before + 1 && fs.existsSync(clip3), `creates ${before}→${after}`);

  // ---------- Agnes treo khi tạo job ----------
  console.log("\n-- Agnes treo khi tạo job --");
  const HANG_PORT = 4322;
  const hangMock = spawn(process.execPath, [path.join(HERE, "mock_agnes.mjs"), "--port", String(HANG_PORT), "--hang-first", "1"], { stdio: "ignore" });
  try {
    check("mock (treo) lên", await waitHealth(`http://127.0.0.1:${HANG_PORT}/health`));
    const outDir4 = path.join(tmp, "out4");
    const t0 = Date.now();
    r = spawnSync(
      process.execPath,
      [AGNES, "make", "--scenes", scenesFile, "--out-dir", outDir4, "--key", KEY, "--base-url", `http://127.0.0.1:${HANG_PORT}`, "--request-timeout", "500"],
      { encoding: "utf8", timeout: 30000 }
    );
    const took = Date.now() - t0;
    check("treo: có timeout, thoát lỗi nhanh (không ngồi chờ thử lại 65s)", r.status !== 0 && took < 15000, `exit=${r.status} ${took}ms`);
    check("treo: báo rõ không tự thử lại", `${r.stdout}${r.stderr}`.includes("không tự thử lại"));
    const hc = await (await mfetch(`http://127.0.0.1:${HANG_PORT}/_count`)).json();
    check("treo: chỉ gửi 1 lần (không tạo job trùng)", hc.attempts === 1, `attempts=${hc.attempts}`);
    check("treo: không ghi jobs.json (chưa có video_id)", !fs.existsSync(path.join(outDir4, "jobs.json")));
  } finally {
    hangMock.kill();
  }
} catch (e) {
  console.error("TEST ERROR:", e);
  failed += 1;
} finally {
  mock.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} kiểm tra THẤT BẠI` : "\nTẤT CẢ PASS");
process.exit(failed ? 1 : 0);
