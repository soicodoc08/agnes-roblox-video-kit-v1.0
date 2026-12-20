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

const HERE = process.env.AGNES_HOME || path.dirname(fileURLToPath(import.meta.url)); // AGNES_HOME: đặt bởi app.mjs khi chạy dạng .exe
const PORT = Number(process.env.UI_PORT || 4181);
const HOST = "127.0.0.1";
const OUT = path.join(HERE, "out");
const CLIPS = path.join(OUT, "clips");
const FINAL = path.join(OUT, "roblox_horror_60s.mp4");
const SCENES = path.join(HERE, "scenes.json");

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

function status() {
  const clips = fs.existsSync(CLIPS) ? fs.readdirSync(CLIPS).filter((f) => /^scene_\d+\.mp4$/.test(f)) : [];
  let pending = [];
  try { pending = Object.keys(JSON.parse(fs.readFileSync(path.join(OUT, "jobs.json"), "utf8")).jobs || {}); } catch {}
  return { running: !!child, clips: clips.map((f) => Number(f.match(/\d+/)[0])), pending: pending.map(Number), final: fs.existsSync(FINAL) };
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
      const d = JSON.parse(await readBody(req));
      const bad = !Array.isArray(d.scenes) || !d.scenes.length ||
        d.scenes.some((s) => !String(s.prompt || "").trim() || !(Number(s.seconds) >= 4 && Number(s.seconds) <= 12));
      if (bad) return json(res, 400, { error: "Kịch bản không hợp lệ: mỗi cảnh cần prompt và seconds từ 4 đến 12" });
      fs.writeFileSync(SCENES, JSON.stringify(d, null, 2), "utf8");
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
      } else if (d.cmd === "concat") {
        if (d.burn) args.push("--burn-captions");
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
