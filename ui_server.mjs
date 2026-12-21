#!/usr/bin/env node
/**
 * ui_server.mjs — giao diện web cục bộ cho agnes.mjs (sửa scenes.json, tạo clip, ghép video, xem kết quả).
 * Chạy:  node ui_server.mjs   rồi mở http://127.0.0.1:4181
 * API key chỉ nằm trong RAM của tiến trình con (biến môi trường), không ghi ra đĩa.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkClipMeta, clipMetaPath, clipPath, writeJsonAtomicSync } from "./clip_meta.mjs";

const HERE = process.env.AGNES_HOME || path.dirname(fileURLToPath(import.meta.url)); // AGNES_HOME: đặt bởi app.mjs khi chạy dạng .exe
const PORT = Number(process.env.UI_PORT || 4181);
const HOST = "127.0.0.1";
const OUT = path.join(HERE, "out");
const CLIPS = path.join(OUT, "clips");
const FINAL = path.join(OUT, "roblox_horror_60s.mp4");
const SCENES = path.join(HERE, "scenes.json");
const TRASH = path.join(OUT, "trash");
const CLIP_FILE_RE = /^scene_(\d+)\.mp4(?:\.part|\.meta\.json)?$/;

let child = null;
let logs = [];
let base = 0; // số dòng log đã bị cắt bớt
const push = (s) => {
  for (const l of String(s).split(/\r?\n/)) if (l.trim()) logs.push(l);
  if (logs.length > 2000) {
    base += logs.length - 2000;
    logs = logs.slice(-2000);
  }
};
const json = (res, code, o) => {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(o));
};
const readBody = (req) =>
  new Promise((ok, no) => {
    let s = "";
    req.on("data", (c) => {
      s += c;
      if (s.length > 1e6) { no(new Error("body quá lớn")); req.destroy(); }
    });
    req.on("end", () => ok(s));
    req.on("error", no);
  });

function serveVideo(req, res, file) {
  fs.stat(file, (e, st) => {
    if (e || !st.isFile()) { res.writeHead(404); return res.end("404"); }
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "");
    let s = 0, t = st.size - 1, code = 200;
    const h = { "Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Cache-Control": "no-store" };
    if (m) {
      s = Number(m[1]);
      if (m[2]) t = Math.min(Number(m[2]), t);
      code = 206;
      h["Content-Range"] = `bytes ${s}-${t}/${st.size}`;
    }
    h["Content-Length"] = t - s + 1;
    res.writeHead(code, h);
    fs.createReadStream(file, { start: s, end: t }).pipe(res);
  });
}

const relHome = (p) => path.relative(HERE, p).split(path.sep).join("/");

// Chuyển file vào out/trash/<timestamp>-<label>/ thay vì xóa thẳng (có thể khôi phục thủ công).
function trashFiles(files, label) {
  const existing = [...new Set(files)].filter((f) => {
    try { return fs.statSync(f).isFile(); } catch { return false; }
  });
  if (!existing.length) return { removed: [], trashDir: null };
  let dir = path.join(TRASH, `${Date.now()}-${label}`);
  let n = 1;
  while (fs.existsSync(dir)) dir = path.join(TRASH, `${Date.now()}-${label}-${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  const moved = [];
  for (const f of existing) {
    const base = path.basename(f);
    try {
      fs.renameSync(f, path.join(dir, base));
      moved.push(base);
    } catch (e) {
      push(`không chuyển được ${base} vào thau: ${e.message}`);
    }
  }
  if (!moved.length) {
    try { fs.rmdirSync(dir); } catch {}
    return { removed: [], trashDir: null };
  }
  return { removed: moved, trashDir: relHome(dir) };
}

function clipFilesFor(id) {
  return [clipPath(CLIPS, id), `${clipPath(CLIPS, id)}.part`, clipMetaPath(CLIPS, id)];
}

function status() {
  const clipFiles = fs.existsSync(CLIPS) ? fs.readdirSync(CLIPS).filter((f) => /^scene_\d+\.mp4$/.test(f)) : [];
  const clips = clipFiles.map((f) => Number(f.match(/\d+/)[0]));
  let pending = [];
  try { pending = Object.keys(JSON.parse(fs.readFileSync(path.join(OUT, "jobs.json"), "utf8")).jobs || {}); } catch {}
  const pendingIds = pending.map(Number);
  const pendingSet = new Set(pendingIds);
  const stale = [];
  const staleReasons = {};
  const orphans = [];
  let scfg = null;
  try { scfg = JSON.parse(fs.readFileSync(SCENES, "utf8")); } catch {}
  const sceneIds = new Set((scfg?.scenes || []).map((s) => Number(s.id)));
  if (scfg && Array.isArray(scfg.scenes)) {
    const onDisk = new Set(clipFiles.map((f) => path.join(CLIPS, f)));
    for (const s of scfg.scenes) {
      const id = Number(s.id);
      if (!onDisk.has(clipPath(CLIPS, id)) || pendingSet.has(id)) continue;
      const chk = checkClipMeta(clipMetaPath(CLIPS, id), s, scfg);
      if (!chk.fresh) {
        stale.push(id);
        staleReasons[id] = chk.reason;
      }
    }
    if (fs.existsSync(CLIPS)) {
      for (const f of fs.readdirSync(CLIPS)) {
        const m = CLIP_FILE_RE.exec(f);
        if (m && !sceneIds.has(Number(m[1]))) orphans.push(f);
      }
    }
  }
  return { running: !!child, clips, pending: pendingIds, final: fs.existsSync(FINAL), stale, staleReasons, orphans };
}

const server = http.createServer(async (req, res) => {
  try {
    // Chặn DNS-rebinding và request chéo trang: host phải là localhost, request ghi phải có header X-UI.
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(String(req.headers.host || ""))) { res.writeHead(403); return res.end(); }
    const GET = req.method === "GET";
    if (!GET && req.headers["x-ui"] !== "1") return json(res, 403, { error: "thiếu header X-UI" });
    const u = new URL(req.url, "http://x");
    const p = u.pathname;

    if (GET && p === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(globalThis.__UI_HTML ?? fs.readFileSync(path.join(HERE, "ui.html")));
    }
    if (p === "/api/scenes" && GET) return json(res, 200, JSON.parse(fs.readFileSync(SCENES, "utf8")));
    if (p === "/api/scenes" && req.method === "PUT") {
      const d = JSON.parse(await readBody(req)) || {};
      if (typeof d.character === "string") d.character = d.character.trim().slice(0, 800);
      const bad = !Array.isArray(d.scenes) || !d.scenes.length ||
        d.scenes.some((s) => !String(s.prompt || "").trim() || !(Number(s.seconds) >= 4 && Number(s.seconds) <= 12) ||
          !Number.isInteger(Number(s.id)) || Number(s.id) < 1) ||
        new Set(d.scenes.map((s) => Number(s.id))).size !== d.scenes.length;
      if (bad) return json(res, 400, { error: "Kịch bản không hợp lệ: mỗi cảnh cần id dương duy nhất, prompt và seconds từ 4 đến 12" });
      d.scenes.forEach((s) => { s.id = Number(s.id); });
      writeJsonAtomicSync(SCENES, d);
      return json(res, 200, { ok: true });
    }
    if (p === "/api/status" && GET) return json(res, 200, status());
    if (p === "/api/log" && GET) {
      const from = Math.max(0, Number(u.searchParams.get("from")) || 0);
      return json(res, 200, { lines: logs.slice(Math.max(0, from - base)), next: base + logs.length });
    }
    if (p === "/api/run" && req.method === "POST") {
      if (child) return json(res, 409, { error: "Đang có tác vụ chạy" });
      const d = JSON.parse((await readBody(req)) || "{}");
      const args = [d.cmd];
      if (d.cmd === "make") {
        if (!d.key) return json(res, 400, { error: "Thiếu API key" });
        const only = (d.only || []).map(Number).filter(Boolean);
        if (only.length) args.push("--only", only.join(","));
        if (d.force) args.push("--force");
        if (d.forceStale) args.push("--force-stale");
      } else if (d.cmd === "concat") {
        const sc = JSON.parse(fs.readFileSync(SCENES, "utf8")).scenes || [];
        const miss = sc.filter((s) => !fs.existsSync(path.join(CLIPS, `scene_${String(s.id).padStart(2, "0")}.mp4`))).map((s) => s.id);
        if (miss.length) return json(res, 400, { error: `Chưa có clip cho cảnh ${miss.join(", ")}. Hãy tạo clip trước.` });
        if (d.burn) args.push("--burn-captions");
        if (d.grade === false) args.push("--no-grade");
      } else return json(res, 400, { error: "cmd không hợp lệ" });
      push(`──── chạy: ${d.cmd} ────`);
      // Dạng .exe: chạy lại chính file .exe với cờ --agnes; dạng script: chạy node agnes.mjs.
      const full = process.env.AGNES_SELF ? ["--agnes", ...args] : [path.join(HERE, "agnes.mjs"), ...args];
      child = spawn(process.execPath, full, { cwd: HERE, env: { ...process.env, AGNES_API_KEY: d.key || "" } });
      child.stdout.on("data", push);
      child.stderr.on("data", push);
      child.on("error", (e) => { push(`lỗi khởi chạy: ${e.message}`); child = null; });
      child.on("close", (c) => { push(`──── kết thúc (mã ${c}) ────`); child = null; });
      return json(res, 202, { ok: true });
    }
    if (p === "/api/stop" && req.method === "POST") {
      if (child) { child.kill(); push("──── đã yêu cầu dừng ────"); }
      return json(res, 200, { ok: true });
    }
    if (p === "/api/reset" && req.method === "POST") {
      if (child) return json(res, 409, { error: "Đang có tác vụ chạy, hãy dừng trước khi reset." });
      const files = [];
      if (fs.existsSync(CLIPS)) {
        for (const f of fs.readdirSync(CLIPS)) if (CLIP_FILE_RE.test(f)) files.push(path.join(CLIPS, f));
      }
      for (const f of ["jobs.json", "captions.ass"]) files.push(path.join(OUT, f));
      files.push(FINAL);
      const tr = trashFiles(files, "reset");
      logs = []; base = 0;
      push(tr.trashDir ? `──── đã reset toàn bộ tiến trình (sao lưu: ${tr.trashDir}) ────` : "──── đã reset toàn bộ tiến trình ────");
      return json(res, 200, { ok: true, trashed: tr.removed, trashDir: tr.trashDir });
    }
    if (p === "/api/backup-scenes" && req.method === "POST") {
      let d = {};
      try { d = JSON.parse((await readBody(req)) || "{}"); } catch {}
      const label = String(d.label || "scenes").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "scenes";
      if (!fs.existsSync(SCENES)) return json(res, 200, { ok: true, trashDir: null });
      let dir = path.join(TRASH, `${Date.now()}-${label}`);
      let n = 1;
      while (fs.existsSync(dir)) dir = path.join(TRASH, `${Date.now()}-${label}-${n++}`);
      fs.mkdirSync(dir, { recursive: true });
      try {
        fs.copyFileSync(SCENES, path.join(dir, "scenes.json"));
      } catch (e) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
        return json(res, 500, { error: `Không sao lưu được scenes.json: ${e.message}` });
      }
      const rel = relHome(dir);
      push(`──── sao lưu scenes.json: ${rel}/scenes.json ────`);
      return json(res, 200, { ok: true, trashDir: rel });
    }
    if (p === "/api/cleanup" && req.method === "POST") {
      if (child) return json(res, 409, { error: "Đang có tác vụ chạy, hãy dừng trước khi dọn clip." });
      let keep;
      try {
        const sc = JSON.parse(fs.readFileSync(SCENES, "utf8")).scenes || [];
        keep = new Set(sc.map((s) => Number(s.id)));
      } catch (e) {
        return json(res, 500, { error: `Không đọc được scenes.json: ${e.message}` });
      }
      const files = [];
      if (fs.existsSync(CLIPS)) {
        for (const f of fs.readdirSync(CLIPS)) {
          const m = CLIP_FILE_RE.exec(f);
          if (!m || keep.has(Number(m[1]))) continue;
          files.push(path.join(CLIPS, f));
        }
      }
      const tr = trashFiles(files, "cleanup");
      if (tr.removed.length) push(`──── dọn clip không dùng: ${tr.removed.join(", ")} → ${tr.trashDir} ────`);
      return json(res, 200, { ok: true, removed: tr.removed, trashDir: tr.trashDir });
    }
    const clipDel = /^\/api\/clip\/(\d+)$/.exec(p);
    if (clipDel && req.method === "DELETE") {
      if (child) return json(res, 409, { error: "Đang có tác vụ chạy, hãy dừng trước khi xóa clip." });
      const id = Number(clipDel[1]);
      const tr = trashFiles(clipFilesFor(id), `clip-${id}`);
      push(`──── xóa clip ${id}${tr.trashDir ? ` (sao lưu: ${tr.trashDir})` : ""} ────`);
      return json(res, 200, { ok: true, trashed: tr.removed, trashDir: tr.trashDir });
    }
    if (p === "/api/script" && req.method === "POST") {
      const d = JSON.parse(await readBody(req));
      const pv = d.provider || {};
      if (!String(d.idea || "").trim()) return json(res, 400, { error: "Thiếu ý tưởng" });
      if (!pv.key || !pv.model) return json(res, 400, { error: "Thiếu API key hoặc tên model (Cài đặt model)" });
      const n = Math.min(10, Math.max(3, Number(d.count) || 7));
      const per = Math.max(4, Math.min(12, Math.round(60 / n)));
      const character = String(d.character || "").trim().slice(0, 800);
      const sys = `Bạn là biên kịch video Roblox story dọc 9:16, thể loại bí ẩn/kinh dị nhẹ, hook mạnh ở cảnh 1 và twist ở cảnh cuối. Chỉ trả về DUY NHẤT một JSON: {"title":string,"scenes":[{"seconds":number,"caption":[string],"prompt":string}]}. Đúng ${n} cảnh, mỗi cảnh khoảng ${per} giây (4-12), tổng khoảng 60 giây. "caption": 1-3 dòng phụ đề tiếng Việt ngắn. "prompt": tiếng Anh, mô tả cảnh + chuyển động máy + không khí, luôn bắt đầu bằng "Roblox-style blocky R15 avatar, smooth plastic toy look, cinematic vertical 9:16 shot." để giữ style nhất quán.${character ? ` Nhân vật cố định cần giữ nhất quán trong mọi cảnh: ${character}.` : ""} Không giải thích gì thêm.`;
      let text = "";
      if (pv.type === "anthropic") {
        const r = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "x-api-key": pv.key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify({ model: pv.model, max_tokens: 4000, system: sys, messages: [{ role: "user", content: d.idea }] }),
          signal: AbortSignal.timeout(120_000)
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) return json(res, 502, { error: `Anthropic ${r.status}: ${j.error?.message || ""}` });
        text = (j.content || []).map((c) => c.text || "").join("");
      } else {
        const base = String(pv.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
        const r = await fetch(`${base}/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${pv.key}`, "content-type": "application/json" },
          body: JSON.stringify({ model: pv.model, messages: [{ role: "system", content: sys }, { role: "user", content: d.idea }] }),
          signal: AbortSignal.timeout(120_000)
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) return json(res, 502, { error: `AI ${r.status}: ${j.error?.message || JSON.stringify(j).slice(0, 160)}` });
        text = j.choices?.[0]?.message?.content || "";
      }
      let out;
      try { out = JSON.parse((text.match(/\{[\s\S]*\}/) || [""])[0]); } catch { out = null; }
      if (!out || !Array.isArray(out.scenes) || !out.scenes.length) return json(res, 502, { error: "AI không trả về kịch bản đúng định dạng, hãy thử lại" });
      const scenes = out.scenes.map((s, i) => ({
        id: i + 1,
        seconds: Math.min(12, Math.max(4, Math.round(Number(s.seconds) || per))),
        caption: Array.isArray(s.caption) ? s.caption.map(String) : String(s.caption || ""),
        prompt: String(s.prompt || "").trim()
      })).filter((s) => s.prompt);
      return json(res, 200, { title: String(out.title || "Kịch bản mới"), scenes });
    }
    const cm = /^\/files\/clip\/(scene_\d+\.mp4)$/.exec(p);
    if (GET && cm) return serveVideo(req, res, path.join(CLIPS, cm[1]));
    if (GET && p === "/files/final") return serveVideo(req, res, FINAL);

    res.writeHead(404);
    res.end("404");
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: String(e?.message || e) });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Giao diện sẵn sàng: http://${HOST}:${PORT}  (Ctrl+C để dừng)`);
  if (process.env.AGNES_SELF && process.platform === "win32") spawn("cmd", ["/c", "start", "", `http://${HOST}:${PORT}`], { stdio: "ignore", detached: true }).unref();
});
