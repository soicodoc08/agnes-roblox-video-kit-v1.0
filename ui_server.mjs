1	#!/usr/bin/env node
2	/**
3	 * ui_server.mjs — giao diện web cục bộ cho agnes.mjs (sửa scenes.json, tạo clip, ghép video, xem kết quả).
4	 * Chạy:  node ui_server.mjs   rồi mở http://127.0.0.1:4181
5	 * API key chỉ nằm trong RAM của tiến trình con (biến môi trường), không ghi ra đĩa.
6	 */
7	import http from "node:http";
8	import fs from "node:fs";
9	import path from "node:path";
10	import { spawn } from "node:child_process";
11	import { fileURLToPath } from "node:url";
12	
13	const HERE = process.env.AGNES_HOME || path.dirname(fileURLToPath(import.meta.url)); // AGNES_HOME: đặt bởi app.mjs khi chạy dạng .exe
14	const PORT = Number(process.env.UI_PORT || 4181);
15	const HOST = "127.0.0.1";
16	const OUT = path.join(HERE, "out");
17	const CLIPS = path.join(OUT, "clips");
18	const FINAL = path.join(OUT, "roblox_horror_60s.mp4");
19	const SCENES = path.join(HERE, "scenes.json");
20	
21	let child = null;
22	let logs = [];
23	let base = 0; // số dòng log đã bị cắt bớt
24	const push = (s) => {
25	  for (const l of String(s).split(/\r?\n/)) if (l.trim()) logs.push(l);
26	  if (logs.length > 2000) {
27	    base += logs.length - 2000;
28	    logs = logs.slice(-2000);
29	  }
30	};
31	const json = (res, code, o) => {
32	  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
33	  res.end(JSON.stringify(o));
34	};
35	const readBody = (req) =>
36	  new Promise((ok, no) => {
37	    let s = "";
38	    req.on("data", (c) => {
39	      s += c;
40	      if (s.length > 1e6) { no(new Error("body quá lớn")); req.destroy(); }
41	    });
42	    req.on("end", () => ok(s));
43	    req.on("error", no);
44	  });
45	
46	function serveVideo(req, res, file) {
47	  fs.stat(file, (e, st) => {
48	    if (e || !st.isFile()) { res.writeHead(404); return res.end("404"); }
49	    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "");
50	    let s = 0, t = st.size - 1, code = 200;
51	    const h = { "Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Cache-Control": "no-store" };
52	    if (m) {
53	      s = Number(m[1]);
54	      if (m[2]) t = Math.min(Number(m[2]), t);
55	      code = 206;
56	      h["Content-Range"] = `bytes ${s}-${t}/${st.size}`;
57	    }
58	    h["Content-Length"] = t - s + 1;
59	    res.writeHead(code, h);
60	    fs.createReadStream(file, { start: s, end: t }).pipe(res);
61	  });
62	}
63	
64	function status() {
65	  const clips = fs.existsSync(CLIPS) ? fs.readdirSync(CLIPS).filter((f) => /^scene_\d+\.mp4$/.test(f)) : [];
66	  let pending = [];
67	  try { pending = Object.keys(JSON.parse(fs.readFileSync(path.join(OUT, "jobs.json"), "utf8")).jobs || {}); } catch {}
68	  return { running: !!child, clips: clips.map((f) => Number(f.match(/\d+/)[0])), pending: pending.map(Number), final: fs.existsSync(FINAL) };
69	}
70	
71	const server = http.createServer(async (req, res) => {
72	  try {
73	    // Chặn DNS-rebinding và request chéo trang: host phải là localhost, request ghi phải có header X-UI.
74	    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(String(req.headers.host || ""))) { res.writeHead(403); return res.end(); }
75	    const GET = req.method === "GET";
76	    if (!GET && req.headers["x-ui"] !== "1") return json(res, 403, { error: "thiếu header X-UI" });
77	    const u = new URL(req.url, "http://x");
78	    const p = u.pathname;
79	
80	    if (GET && p === "/") {
81	      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
82	      return res.end(globalThis.__UI_HTML ?? fs.readFileSync(path.join(HERE, "ui.html")));
83	    }
84	    if (p === "/api/scenes" && GET) return json(res, 200, JSON.parse(fs.readFileSync(SCENES, "utf8")));
85	    if (p === "/api/scenes" && req.method === "PUT") {
86	      const d = JSON.parse(await readBody(req));
87	      const bad = !Array.isArray(d.scenes) || !d.scenes.length ||
88	        d.scenes.some((s) => !String(s.prompt || "").trim() || !(Number(s.seconds) >= 4 && Number(s.seconds) <= 12));
89	      if (bad) return json(res, 400, { error: "Kịch bản không hợp lệ: mỗi cảnh cần prompt và seconds từ 4 đến 12" });
90	      fs.writeFileSync(SCENES, JSON.stringify(d, null, 2), "utf8");
91	      return json(res, 200, { ok: true });
92	    }
93	    if (p === "/api/status" && GET) return json(res, 200, status());
94	    if (p === "/api/log" && GET) {
95	      const from = Math.max(0, Number(u.searchParams.get("from")) || 0);
96	      return json(res, 200, { lines: logs.slice(Math.max(0, from - base)), next: base + logs.length });
97	    }
98	    if (p === "/api/run" && req.method === "POST") {
99	      if (child) return json(res, 409, { error: "Đang có tác vụ chạy" });
100	      const d = JSON.parse((await readBody(req)) || "{}");
101	      const args = [d.cmd];
102	      if (d.cmd === "make") {
103	        if (!d.key) return json(res, 400, { error: "Thiếu API key" });
104	        const only = (d.only || []).map(Number).filter(Boolean);
105	        if (only.length) args.push("--only", only.join(","));
106	        if (d.force) args.push("--force");
107	      } else if (d.cmd === "concat") {
108	        const sc = JSON.parse(fs.readFileSync(SCENES, "utf8")).scenes || [];
109	        const miss = sc.filter((s) => !fs.existsSync(path.join(CLIPS, `scene_${String(s.id).padStart(2, "0")}.mp4`))).map((s) => s.id);
110	        if (miss.length) return json(res, 400, { error: `Chưa có clip cho cảnh ${miss.join(", ")}. Hãy tạo clip trước.` });
111	        if (d.burn) args.push("--burn-captions");
112	      } else return json(res, 400, { error: "cmd không hợp lệ" });
113	      push(`──── chạy: ${d.cmd} ────`);
114	      // Dạng .exe: chạy lại chính file .exe với cờ --agnes; dạng script: chạy node agnes.mjs.
115	      const full = process.env.AGNES_SELF ? ["--agnes", ...args] : [path.join(HERE, "agnes.mjs"), ...args];
116	      child = spawn(process.execPath, full, { cwd: HERE, env: { ...process.env, AGNES_API_KEY: d.key || "" } });
117	      child.stdout.on("data", push);
118	      child.stderr.on("data", push);
119	      child.on("error", (e) => { push(`lỗi khởi chạy: ${e.message}`); child = null; });
120	      child.on("close", (c) => { push(`──── kết thúc (mã ${c}) ────`); child = null; });
121	      return json(res, 202, { ok: true });
122	    }
123	    if (p === "/api/stop" && req.method === "POST") {
124	      if (child) { child.kill(); push("──── đã yêu cầu dừng ────"); }
125	      return json(res, 200, { ok: true });
126	    }
127	    if (p === "/api/reset" && req.method === "POST") {
      if (child) return json(res, 409, { error: "Đang có tác vụ chạy, hãy dừng trước khi reset." });
      if (fs.existsSync(CLIPS)) {
        for (const f of fs.readdirSync(CLIPS)) {
          if (/^scene_\d+\.mp4$/.test(f)) fs.rmSync(path.join(CLIPS, f), { force: true });
        }
      }
      try { fs.rmSync(path.join(OUT, "jobs.json"), { force: true }); } catch {}
      try { fs.rmSync(FINAL, { force: true }); } catch {}
      logs = []; base = 0; ffmpegChecked = false;
      push("──── đã reset toàn bộ tiến trình ────");
      return json(res, 200, { ok: true });
    }
    const clipDel = /^\/api\/clip\/(\d+)$/.exec(p);
    if (clipDel && req.method === "DELETE") {
      if (child) return json(res, 409, { error: "Đang có tác vụ chạy, hãy dừng trước khi xóa clip." });
      const id = Number(clipDel[1]);
      const f = path.join(CLIPS, "scene_" + String(id).padStart(2, "0") + ".mp4");
      try { fs.rmSync(f, { force: true }); push("──── xóa clip " + id + " ────"); } catch {}
      return json(res, 200, { ok: true });
    }
    if (p === "/api/script" && req.method === "POST") {
128	      const d = JSON.parse(await readBody(req));
129	      const pv = d.provider || {};
130	      if (!String(d.idea || "").trim()) return json(res, 400, { error: "Thiếu ý tưởng" });
131	      if (!pv.key || !pv.model) return json(res, 400, { error: "Thiếu API key hoặc tên model (Cài đặt model)" });
132	      const n = Math.min(10, Math.max(3, Number(d.count) || 7));
133	      const per = Math.max(4, Math.min(12, Math.round(60 / n)));
134	      const sys = `Bạn là biên kịch video Roblox story dọc 9:16, thể loại bí ẩn/kinh dị nhẹ, hook mạnh ở cảnh 1 và twist ở cảnh cuối. Chỉ trả về DUY NHẤT một JSON: {"title":string,"scenes":[{"seconds":number,"caption":[string],"prompt":string}]}. Đúng ${n} cảnh, mỗi cảnh khoảng ${per} giây (4-12), tổng khoảng 60 giây. "caption": 1-3 dòng phụ đề tiếng Việt ngắn. "prompt": tiếng Anh, mô tả cảnh + chuyển động máy + không khí, luôn bắt đầu bằng "Roblox-style blocky R15 avatar, smooth plastic toy look, cinematic vertical 9:16 shot." để giữ style nhất quán. Không giải thích gì thêm.`;
135	      let text = "";
136	      if (pv.type === "anthropic") {
137	        const r = await fetch("https://api.anthropic.com/v1/messages", {
138	          method: "POST",
139	          headers: { "x-api-key": pv.key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
140	          body: JSON.stringify({ model: pv.model, max_tokens: 4000, system: sys, messages: [{ role: "user", content: d.idea }] })
141	        });
142	        const j = await r.json().catch(() => ({}));
143	        if (!r.ok) return json(res, 502, { error: `Anthropic ${r.status}: ${j.error?.message || ""}` });
144	        text = (j.content || []).map((c) => c.text || "").join("");
145	      } else {
146	        const base = String(pv.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
147	        const r = await fetch(`${base}/chat/completions`, {
148	          method: "POST",
149	          headers: { Authorization: `Bearer ${pv.key}`, "content-type": "application/json" },
150	          body: JSON.stringify({ model: pv.model, messages: [{ role: "system", content: sys }, { role: "user", content: d.idea }] })
151	        });
152	        const j = await r.json().catch(() => ({}));
153	        if (!r.ok) return json(res, 502, { error: `AI ${r.status}: ${j.error?.message || JSON.stringify(j).slice(0, 160)}` });
154	        text = j.choices?.[0]?.message?.content || "";
155	      }
156	      let out;
157	      try { out = JSON.parse((text.match(/\{[\s\S]*\}/) || [""])[0]); } catch { out = null; }
158	      if (!out || !Array.isArray(out.scenes) || !out.scenes.length) return json(res, 502, { error: "AI không trả về kịch bản đúng định dạng, hãy thử lại" });
159	      const scenes = out.scenes.map((s, i) => ({
160	        id: i + 1,
161	        seconds: Math.min(12, Math.max(4, Math.round(Number(s.seconds) || per))),
162	        caption: Array.isArray(s.caption) ? s.caption.map(String) : String(s.caption || ""),
163	        prompt: String(s.prompt || "").trim()
164	      })).filter((s) => s.prompt);
165	      return json(res, 200, { title: String(out.title || "Kịch bản mới"), scenes });
166	    }
167	    const cm = /^\/files\/clip\/(scene_\d+\.mp4)$/.exec(p);
168	    if (GET && cm) return serveVideo(req, res, path.join(CLIPS, cm[1]));
169	    if (GET && p === "/files/final") return serveVideo(req, res, FINAL);
170	
171	    res.writeHead(404);
172	    res.end("404");
173	  } catch (e) {
174	    if (!res.headersSent) json(res, 500, { error: String(e?.message || e) });
175	    else res.end();
176	  }
177	});
178	
179	server.listen(PORT, HOST, () => {
180	  console.log(`Giao diện sẵn sàng: http://${HOST}:${PORT}  (Ctrl+C để dừng)`);
181	  if (process.env.AGNES_SELF && process.platform === "win32") spawn("cmd", ["/c", "start", "", `http://${HOST}:${PORT}`], { stdio: "ignore", detached: true }).unref();
182	});
183	