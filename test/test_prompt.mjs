/**
 * test_prompt.mjs — kiểm tra scenePrompt() qua `agnes.mjs make --dry-run` (không cần mạng/API key/ffmpeg).
 *  - Character chỉ chèn các mệnh đề chưa có trong prompt cảnh (tránh lặp style).
 *  - Prompt đã chứa toàn bộ character thì không chèn gì.
 *  - Prompt không trùng thì chèn đầy đủ character.
 *  - So khớp không phân biệt hoa/thường và dấu câu.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AGNES = path.join(HERE, "..", "agnes.mjs");
let failed = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
  if (!cond) failed += 1;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agnes-prompt-test-"));
let n = 0;
function dryRun(scenesCfg) {
  const dir = path.join(tmp, `case-${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  const scenesFile = path.join(dir, "scenes.json");
  fs.writeFileSync(scenesFile, JSON.stringify(scenesCfg), "utf8");
  return spawnSync(process.execPath, [AGNES, "make", "--dry-run", "--scenes", scenesFile, "--out-dir", path.join(dir, "out")], {
    encoding: "utf8",
  });
}
const count = (s, sub) => s.split(sub).length - 1;

try {
  // 1) Prompt đã có một phần mô tả character → chỉ chèn phần còn thiếu.
  let r = dryRun({
    character: "Teenage Roblox avatar, blocky R15, gray hoodie, short black hair",
    scenes: [{ id: 1, seconds: 8, caption: "A", prompt: "Roblox-style blocky R15 avatar in a gray hoodie, cinematic." }],
  });
  check("overlap: chạy được", r.status === 0, `exit=${r.status}`);
  check(
    "overlap: chỉ chèn mệnh đề còn thiếu",
    r.stdout.includes("prompt: Teenage Roblox avatar, short black hair\nRoblox-style blocky R15 avatar in a gray hoodie, cinematic."),
    r.stdout.slice(-300),
  );
  check("overlap: không lặp 'blocky R15'", count(r.stdout, "blocky R15") === 1, `count=${count(r.stdout, "blocky R15")}`);
  check("overlap: không lặp 'gray hoodie'", count(r.stdout, "gray hoodie") === 1, `count=${count(r.stdout, "gray hoodie")}`);
  check("overlap: 'short black hair' có đúng 1 lần", count(r.stdout, "short black hair") === 1);

  // 2) Prompt đã chứa toàn bộ character (kể cả khác hoa/thường) → không chèn.
  r = dryRun({
    character: "Red cap, blue hoodie",
    scenes: [{ id: 1, seconds: 8, prompt: "A boy with red cap, blue hoodie stands still." }],
  });
  check("đã có đủ character: không chèn thêm", r.status === 0 && r.stdout.includes("prompt: A boy with red cap, blue hoodie stands still."), r.stdout.slice(-300));
  check("đã có đủ character: không lặp", count(r.stdout.toLowerCase(), "red cap") === 1 && count(r.stdout.toLowerCase(), "blue hoodie") === 1);

  // 3) Không trùng → chèn đầy đủ character.
  r = dryRun({
    character: "Red cap, blue hoodie",
    scenes: [{ id: 1, seconds: 8, prompt: "A dark room." }],
  });
  check("không trùng: chèn đầy đủ character", r.status === 0 && r.stdout.includes("prompt: Red cap, blue hoodie\nA dark room."), r.stdout.slice(-300));

  // 4) Không có character → giữ nguyên prompt.
  r = dryRun({ scenes: [{ id: 1, seconds: 8, prompt: "A dark room." }] });
  check("không có character: giữ nguyên prompt", r.status === 0 && r.stdout.includes("prompt: A dark room.") && !r.stdout.includes("prompt: Red cap"), r.stdout.slice(-300));

  // 5) Khác dấu câu/hoa thường vẫn nhận diện trùng (không chèn 'gray hoodie' lần nữa).
  r = dryRun({
    character: "Gray hoodie!",
    scenes: [{ id: 1, seconds: 8, prompt: "A gray hoodie in the rain." }],
  });
  check("khác hoa/thường/dấu câu: nhận diện trùng", r.status === 0 && count(r.stdout.toLowerCase(), "gray hoodie") === 1 && r.stdout.includes("prompt: A gray hoodie in the rain."), r.stdout.slice(-300));

  // 6) Prompt thật trong scenes.json: không còn lặp các cụm style phổ biến.
  const sample = JSON.parse(fs.readFileSync(path.join(HERE, "..", "scenes.json"), "utf8"));
  r = dryRun({ ...sample, scenes: sample.scenes.slice(0, 1) });
  check("scenes.json mẫu: 'smooth plastic toy look' không bị lặp", r.status === 0 && count(r.stdout.toLowerCase(), "smooth plastic toy look") === 1, `count=${count(r.stdout.toLowerCase(), "smooth plastic toy look")}`);
  check("scenes.json mẫu: vẫn giữ phần character chưa có (short black hair)", r.status === 0 && r.stdout.includes("short black hair"), r.stdout.slice(-300));
} catch (e) {
  console.error("TEST ERROR:", e);
  failed += 1;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} kiểm tra THẤT BẠI` : "\nTẤT CẢ PASS");
process.exit(failed ? 1 : 0);
