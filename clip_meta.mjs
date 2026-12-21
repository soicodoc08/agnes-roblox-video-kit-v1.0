/**
 * clip_meta.mjs — dùng chung cho agnes.mjs (CLI) và ui_server.mjs (UI).
 *  - Chuẩn hóa prompt + ghép character (scenePrompt).
 *  - Tính chữ ký (sig) của clip theo prompt/seconds/model/size/aspect_ratio.
 *  - Đọc/ghi metadata cạnh clip (scene_XX.mp4.meta.json) để phát hiện clip cũ.
 *  - Ghi JSON atomic (tmp + rename).
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

export const META_VERSION = 1;

export function padId(id) {
  return String(id).padStart(2, "0");
}
export function clipPath(clipsDir, id) {
  return path.join(clipsDir, `scene_${padId(id)}.mp4`);
}
export function clipMetaPath(clipsDir, id) {
  return `${clipPath(clipsDir, id)}.meta.json`;
}

// Mô tả nhân vật cố định được prepend vào prompt mọi cảnh. Bỏ các mệnh đề đã có
// nguyên văn trong prompt cảnh để tránh lặp style (vd: "blocky R15", "gray hoodie").
export function normPromptText(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}
export function scenePrompt(scene, cfg) {
  const base = String(scene.prompt || "").trim();
  const character = String(cfg.character || "").trim();
  if (!character) return base;
  if (!base) return character;
  const baseNorm = ` ${normPromptText(base)} `;
  const charNorm = normPromptText(character);
  if (charNorm && baseNorm.includes(` ${charNorm} `)) return base;
  const clauses = character.split(/[,;.\n]+/).map((x) => x.trim()).filter(Boolean);
  const missing = clauses.filter((cl) => {
    const n = normPromptText(cl);
    return n && !baseNorm.includes(` ${n} `);
  });
  if (!missing.length) return base;
  return `${missing.join(", ")}\n${base}`;
}

// Chữ ký clip: đổi prompt, character, seconds, model, size hoặc aspectRatio → đổi sig → clip cũ.
export function jobSig(scene, cfg) {
  const parts = [
    cfg.model || "agnes-video-2.5-flash",
    scenePrompt(scene, cfg),
    String(scene.seconds),
    cfg.size || "720P",
    cfg.aspectRatio || "9:16"
  ];
  return crypto.createHash("sha1").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

export function clipMetaFor(scene, cfg, now = new Date()) {
  return {
    v: META_VERSION,
    sig: jobSig(scene, cfg),
    model: cfg.model || "agnes-video-2.5-flash",
    seconds: Number(scene.seconds),
    size: cfg.size || "720P",
    aspectRatio: cfg.aspectRatio || "9:16",
    savedAt: now.toISOString()
  };
}

export function readJsonSync(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// Trả { fresh, reason }. Không cần API key; chỉ dựa vào metadata cạnh clip.
export function checkClipMeta(metaFile, scene, cfg) {
  const meta = readJsonSync(metaFile);
  if (!meta) return { fresh: false, reason: "chưa có metadata (clip từ bản cũ hoặc file metadata bị thiếu)" };
  if (meta.v !== META_VERSION) return { fresh: false, reason: "metadata phiên bản cũ" };
  if (meta.sig !== jobSig(scene, cfg)) return { fresh: false, reason: "kịch bản/cài đặt đã thay đổi" };
  return { fresh: true, reason: "" };
}

export function writeJsonAtomicSync(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

export async function writeJsonAtomic(file, obj) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await fsp.writeFile(tmp, JSON.stringify(obj, null, 2), "utf8");
    await fsp.rename(tmp, file);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}
