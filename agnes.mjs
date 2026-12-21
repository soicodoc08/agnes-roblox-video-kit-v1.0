1	#!/usr/bin/env node
2	/**
3	 * agnes.mjs — tạo clip AI bằng Agnes Video 2.5 Flash rồi ghép thành video dọc 60s.
4	 *
5	 *   node agnes.mjs make   --key agnes_xxx        # tạo + tải các clip còn thiếu
6	 *   node agnes.mjs make   --dry-run              # chỉ in prompt, không gọi API
7	 *   node agnes.mjs concat --burn-captions        # ghép clip + chèn phụ đề tiếng Việt
8	 *   node agnes.mjs all    --key agnes_xxx        # make + concat (mặc định)
9	 *
10	 * Key cũng có thể đặt qua biến môi trường AGNES_API_KEY.
11	 * Cần Node 18+ (dùng fetch) và ffmpeg/ffprobe trong PATH (hoặc FFMPEG_PATH / FFPROBE_PATH).
12	 *
13	 * Resume: mỗi job đã tạo được ghi vào <out-dir>/jobs.json (không chứa API key). Nếu script bị tắt
14	 * hoặc timeout giữa chừng, chạy lại `make` sẽ poll tiếp job cũ thay vì tạo job mới (không tốn thêm quota).
15	 */
16	import fs from "node:fs/promises";
17	import { existsSync } from "node:fs";
18	import crypto from "node:crypto";
19	import path from "node:path";
20	import { spawn } from "node:child_process";
21	import { fileURLToPath } from "node:url";
22	import process from "node:process";
23	
24	const HERE = process.env.AGNES_HOME || path.dirname(fileURLToPath(import.meta.url)); // AGNES_HOME: đặt bởi app.mjs khi chạy dạng .exe
25	// Ưu tiên biến môi trường, rồi ffmpeg.exe/ffprobe.exe đặt cạnh chương trình, rồi PATH.
26	const localBin = (n) => { const f = path.join(HERE, process.platform === "win32" ? `${n}.exe` : n); return existsSync(f) ? f : n; };
27	const FFMPEG = process.env.FFMPEG_PATH || localBin("ffmpeg");
28	const FFPROBE = process.env.FFPROBE_PATH || localBin("ffprobe");
29	
30	// ---------- CLI ----------
31	const argv = process.argv.slice(2);
32	const cmd = argv[0] && !argv[0].startsWith("-") ? argv[0] : "all";
33	
34	function flag(name) {
35	  return argv.includes(`--${name}`);
36	}
37	function opt(name, fallback) {
38	  const i = argv.indexOf(`--${name}`);
39	  if (i < 0) return fallback;
40	  const v = argv[i + 1];
41	  return v && !v.startsWith("--") ? v : fallback;
42	}
43	
44	// Chỉ đổi khi test với mock (--base-url) hoặc cần poll nhanh hơn (--poll-ms).
45	const BASE = String(opt("base-url", process.env.AGNES_BASE_URL || "https://apihub.agnes-ai.com")).replace(/\/+$/, "");
46	const POLL_MS = Math.max(50, Number(opt("poll-ms", 5000)) || 5000);
47	const POLL_TIMEOUT_MS = 20 * 60 * 1000;
48	
49	const log = (msg) => console.log(`[${new Date().toLocaleTimeString("vi-VN", { hour12: false })}] ${msg}`);
50	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
51	
52	// ---------- process helpers ----------
53	function run(bin, args, opts = {}) {
54	  return new Promise((resolve, reject) => {
55	    const p = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], ...opts });
56	    let out = "";
57	    let err = "";
58	    p.stdout.on("data", (d) => (out += d));
59	    p.stderr.on("data", (d) => (err += d));
60	    p.on("error", reject);
61	    p.on("close", (code) => {
62	      if (code === 0) resolve({ out, err });
63	      else reject(new Error(`${bin} exit ${code}\n${err.slice(-1200)}`));
64	    });
65	  });
66	}
67	
68	async function probe(file) {
69	  const { out } = await run(FFPROBE, [
70	    "-v", "error",
71	    "-show_entries", "format=duration:stream=codec_type",
72	    "-of", "json",
73	    file
74	  ]);
75	  const j = JSON.parse(out);
76	  return {
77	    dur: Number(j.format?.duration) || 0,
78	    hasAudio: (j.streams || []).some((s) => s.codec_type === "audio")
79	  };
80	}
81	
82	// ---------- Agnes API ----------
83	function apiKey() {
84	  const key = opt("key", process.env.AGNES_API_KEY || "");
85	  if (!key) {
86	    console.error(
87	      "Thiếu API key.\n" +
88	      "  Lấy key free tại https://platform.agnes-ai.com → mục API Key → Create.\n" +
89	      "  Rồi chạy: node agnes.mjs make --key agnes_xxx\n" +
90	      "  (hoặc đặt biến môi trường AGNES_API_KEY)"
91	    );
92	    process.exit(2);
93	  }
94	  return key;
95	}
96	
97	async function createJob(key, scene, cfg) {
98	  const body = {
99	    model: cfg.model || "agnes-video-2.5-flash",
100	    prompt: scene.prompt,
101	    seconds: String(scene.seconds),
102	    mode: "text",
103	    size: cfg.size || "720P",
104	    aspect_ratio: cfg.aspectRatio || "9:16"
105	  };
106	  const res = await fetch(`${BASE}/v1/videos`, {
107	    method: "POST",
108	    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
109	    body: JSON.stringify(body)
110	  });
111	  const text = await res.text();
112	  if (!res.ok) throw new Error(`POST /v1/videos ${res.status}: ${text.slice(0, 400)}`);
113	  return JSON.parse(text);
114	}
115	
116	async function pollJob(key, videoId, cfg, timeoutMs) {
117	  const model = cfg.model || "agnes-video-2.5-flash";
118	  const url = `${BASE}/agnesapi?video_id=${encodeURIComponent(videoId)}&model_name=${encodeURIComponent(model)}`;
119	  const started = Date.now();
120	  let lastPct = -1;
121	  while (Date.now() - started < timeoutMs) {
122	    const res = await fetch(url, { headers: { Authorization: `Bearer ${key}` } });
123	    const text = await res.text();
124	    if (!res.ok) {
125	      if (res.status === 429) {
126	        await sleep(10000);
127	        continue;
128	      }
129	      const err = new Error(`GET /agnesapi ${res.status}: ${text.slice(0, 300)}`);
130	      err.status = res.status; // 404 = job không còn tồn tại trên Agnes
131	      throw err;
132	    }
133	    const j = JSON.parse(text);
134	    const pct = Number(j.progress) || 0;
135	    if (pct !== lastPct) {
136	      log(`  render ${pct}% (${j.status})`);
137	      lastPct = pct;
138	    }
139	    if (j.status === "completed") {
140	      if (!j.url) throw new Error("completed nhưng không có url");
141	      return j.url;
142	    }
143	    if (j.status === "failed") {
144	      const err = new Error(`render failed: ${JSON.stringify(j.error || j).slice(0, 400)}`);
145	      err.renderFailed = true;
146	      throw err;
147	    }
148	    await sleep(POLL_MS);
149	  }
150	  const err = new Error(`timeout sau ${Math.round(timeoutMs / 1000)}s — chạy lại lệnh make để poll tiếp job này (không tạo job mới)`);
151	  err.timeout = true;
152	  throw err;
153	}
154	
155	async function download(url, file) {
156	  const res = await fetch(url);
157	  if (!res.ok) throw new Error(`download ${res.status}`);
158	  const buf = Buffer.from(await res.arrayBuffer());
159	  if (buf.length < 10000) throw new Error(`file tải về quá nhỏ (${buf.length} bytes)`);
160	  await fs.writeFile(file, buf);
161	  return buf.length;
162	}
163	
164	// ---------- jobs.json (resume) ----------
165	// Chỉ lưu video_id + chữ ký kịch bản của từng scene. KHÔNG lưu API key.
166	function jobSig(scene, cfg) {
167	  const parts = [
168	    cfg.model || "agnes-video-2.5-flash",
169	    scene.prompt,
170	    String(scene.seconds),
171	    cfg.size || "720P",
172	    cfg.aspectRatio || "9:16"
173	  ];
174	  return crypto.createHash("sha1").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
175	}
176	
177	async function loadJobs(file) {
178	  try {
179	    const j = JSON.parse(await fs.readFile(file, "utf8"));
180	    return j && typeof j.jobs === "object" && j.jobs ? j.jobs : {};
181	  } catch {
182	    return {};
183	  }
184	}
185	
186	async function saveJobs(file, jobs) {
187	  if (!Object.keys(jobs).length) {
188	    await fs.rm(file, { force: true });
189	    return;
190	  }
191	  await fs.mkdir(path.dirname(file), { recursive: true });
192	  const tmp = `${file}.tmp`;
193	  await fs.writeFile(tmp, JSON.stringify({ jobs }, null, 2), "utf8");
194	  await fs.rename(tmp, file);
195	}
196	
197	// ---------- make ----------
198	async function make({ key, scenes, clipsDir, jobsFile, only, force, dryRun, cfg }) {
199	  await fs.mkdir(clipsDir, { recursive: true });
200	  const jobs = dryRun ? {} : await loadJobs(jobsFile);
201	  // Giữ đúng khoảng cách 1 video/phút kể cả khi job trước được tạo ở lần chạy trước.
202	  let lastCreate = Object.values(jobs).reduce((m, j) => Math.max(m, Number(j.createdAt) || 0), 0);
203	
204	  for (const s of scenes) {
205	    if (only.length && !only.includes(s.id)) continue;
206	    const file = path.join(clipsDir, `scene_${String(s.id).padStart(2, "0")}.mp4`);
207	
208	    if (existsSync(file) && !force) {
209	      if (jobs[s.id]) {
210	        delete jobs[s.id]; // clip đã có → job ghi nhớ không còn cần
211	        await saveJobs(jobsFile, jobs);
212	      }
213	      log(`scene ${s.id}: đã có, bỏ qua (dùng --force để làm lại)`);
214	      continue;
215	    }
216	    if (dryRun) {
217	      log(`scene ${s.id} · ${s.seconds}s · "${[].concat(s.caption || "").join(" / ")}"`);
218	      log(`  prompt: ${s.prompt.slice(0, 120)}...`);
219	      continue;
220	    }
221	
222	    const sig = jobSig(s, cfg);
223	    let videoId = null;
224	    const saved = jobs[s.id];
225	    if (saved && !force) {
226	      if (saved.sig === sig) {
227	        videoId = saved.videoId;
228	        log(`scene ${s.id}: tiếp tục job ${videoId} đã tạo trước đó (không tốn thêm quota)`);
229	      } else {
230	        log(`scene ${s.id}: kịch bản đã đổi so với job cũ ${saved.videoId} — bỏ job cũ, tạo job mới`);
231	      }
232	    }
233	
234	    // Poll tới khi xong. Job chết hẳn (render failed / 404) thì xóa record; còn lại (timeout, lỗi mạng,
235	    // 5xx) giữ record để lần chạy sau poll tiếp.
236	    const waitFor = async (id) => {
237	      try {
238	        return await pollJob(key, id, cfg, POLL_TIMEOUT_MS);
239	      } catch (e) {
240	        if (e.renderFailed || e.status === 404) {
241	          e.dead = true;
242	          delete jobs[s.id];
243	          await saveJobs(jobsFile, jobs);
244	        }
245	        throw e;
246	      }
247	    };
248	
249	    let url = null;
250	    if (videoId) {
251	      try {
252	        url = await waitFor(videoId);
253	      } catch (e) {
254	        if (!e.dead) throw e;
255	        log(`scene ${s.id}: job cũ không dùng được (${e.message}) — tạo job mới`);
256	        videoId = null;
257	      }
258	    }
259	
260	    if (!videoId) {
261	      if (lastCreate) {
262	        const wait = 62000 - (Date.now() - lastCreate);
263	        if (wait > 0) {
264	          log(`chờ ${Math.ceil(wait / 1000)}s (giới hạn 1 video/phút của bản free)`);
265	          await sleep(wait);
266	        }
267	      }
268	
269	      let job;
270	      for (let attempt = 1; ; attempt++) {
271	        try {
272	          job = await createJob(key, s, cfg);
273	          break;
274	        } catch (e) {
275	          if (attempt >= 3) throw e;
276	          log(`scene ${s.id}: tạo job lỗi (${e.message}) — thử lại sau 65s`);
277	          await sleep(65000);
278	        }
279	      }
280	      lastCreate = Date.now();
281	
282	      videoId = job.video_id || job.id;
283	      if (!videoId) throw new Error(`không thấy video_id trong response: ${JSON.stringify(job).slice(0, 300)}`);
284	      jobs[s.id] = { videoId, sig, createdAt: lastCreate };
285	      await saveJobs(jobsFile, jobs); // ghi ngay: có crash/timeout cũng không mất job đã tốn quota
286	      log(`scene ${s.id}: job ${videoId} — đang render...`);
287	
288	      url = await waitFor(videoId);
289	    }
290	
291	    const bytes = await download(url, file);
292	    delete jobs[s.id];
293	    await saveJobs(jobsFile, jobs);
294	    log(`scene ${s.id}: xong → ${path.basename(file)} (${(bytes / 1048576).toFixed(1)} MB)`);
295	  }
296	}
297	
298	// ---------- captions (ASS) ----------
299	function assTime(sec) {
300	  const h = Math.floor(sec / 3600);
301	  const m = Math.floor((sec % 3600) / 60);
302	  const s = sec % 60;
303	  return `${h}:${String(m).padStart(2, "0")}:${s.toFixed(2).padStart(5, "0")}`;
304	}
305	
306	// `caption` trong scenes.json có thể là chuỗi (1 dòng suốt clip) hoặc mảng chuỗi (các dòng
307	// ngắn hiện lần lượt, chia đều thời lượng clip).
308	// WrapStyle 0 = tự xuống dòng theo lề (WrapStyle 2 từng làm câu dài tràn khỏi khung 720px).
309	// marginV = khoảng cách từ đáy khung; mặc định 240 để chữ không bị nút/mô tả của TikTok/Shorts che.
310	async function writeAss(file, scenes, durations, font, marginV = 240) {
311	  const head = [
312	    "[Script Info]",
313	    "ScriptType: v4.00+",
314	    "PlayResX: 720",
315	    "PlayResY: 1280",
316	    "WrapStyle: 0",
317	    "ScaledBorderAndShadow: yes",
318	    "",
319	    "[V4+ Styles]",
320	    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
321	    `Style: Cap,${font},44,&H00FFFFFF,&H000000FF,&H00141414,&H80000000,0,0,0,0,100,100,0,0,1,3,1,2,36,36,${marginV},1`,
322	    "",
323	    "[Events]",
324	    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"
325	  ];
326	
327	  let t = 0;
328	  const events = [];
329	  scenes.forEach((s, i) => {
330	    const dur = durations[i] || s.seconds;
331	    const lines = [].concat(s.caption ?? "").map((x) => String(x).trim()).filter(Boolean);
332	    if (lines.length) {
333	      const from = t + 0.3;
334	      const to = Math.max(from + 1.2, t + dur - 0.3);
335	      const slot = (to - from) / lines.length;
336	      lines.forEach((line, k) => {
337	        const start = from + k * slot;
338	        const end = k === lines.length - 1 ? to : start + slot;
339	        const fade = Math.min(200, Math.floor(((end - start) * 1000) / 4));
340	        const text = `{\\fad(${fade},${fade})}${line.replace(/\r?\n/g, "\\N")}`;
341	        events.push(`Dialogue: 0,${assTime(start)},${assTime(end)},Cap,,0,0,0,,${text}`);
342	      });
343	    }
344	    t += dur;
345	  });
346	
347	  await fs.writeFile(file, [...head, ...events, ""].join("\n"), "utf8");
348	  return t;
349	}
350	
351	// ---------- concat ----------
352	async function concat({ scenes, clipsDir, outFile, outDir, burnCaptions, font, captionMargin }) {
353	  await fs.mkdir(outDir, { recursive: true });
354	
355	  const files = [];
356	  const durs = [];
357	  for (const s of scenes) {
358	    const f = path.join(clipsDir, `scene_${String(s.id).padStart(2, "0")}.mp4`);
359	    if (!existsSync(f)) throw new Error(`thiếu clip: ${f}\nChạy "node agnes.mjs make" trước.`);
360	    const info = await probe(f);
361	    if (!info.dur) throw new Error(`không đọc được thời lượng: ${f}`);
362	    files.push(f);
363	    durs.push(info.dur);
364	  }
365	
366	  const args = [];
367	  const chains = [];
368	  const segs = [];
369	  let idx = 0;
370	
371	  for (let i = 0; i < files.length; i++) {
372	    const info = await probe(files[i]);
373	    args.push("-i", files[i]);
374	    const v = idx;
375	    let a;
376	    if (info.hasAudio) {
377	      a = idx; // audio nằm cùng input với video
378	      idx += 1;
379	    } else {
380	      idx += 1;
381	      args.push("-f", "lavfi", "-t", info.dur.toFixed(3), "-i", "anullsrc=r=48000:cl=stereo");
382	      a = idx;
383	      idx += 1;
384	    }
385	    chains.push(
386	      `[${v}:v]scale=720:1280:force_original_aspect_ratio=decrease,` +
387	      `pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24,format=yuv420p,eq=contrast=1.05:brightness=-0.03:saturation=0.95,colorbalance=rs=-0.04:gs=0.0:bs=0.04[v${i}]`
388	    );
389	    chains.push(
390	      `[${a}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
391	      `apad,atrim=0:${info.dur.toFixed(3)}[a${i}]`
392	    );
393	    segs.push(`[v${i}][a${i}]`);
394	  }
395	
396	  chains.push(`${segs.join("")}concat=n=${files.length}:v=1:a=1[vcat][aout]`);
397	
398	  let vmap = "[vcat]";
399	  if (burnCaptions) {
400	    const assName = "captions.ass";
401	    const total = await writeAss(path.join(outDir, assName), scenes, durs, font, captionMargin);
402	    log(`phụ đề: ${assName} (${scenes.length} dòng, ~${total.toFixed(1)}s)`);
403	    chains.push(`[vcat]ass=${assName}[vout]`);
404	    vmap = "[vout]";
405	  }
406	
407	  args.push(
408	    "-filter_complex", chains.join(";"),
409	    "-map", vmap, "-map", "[aout]",
410	    "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p", "-r", "24",
411	    "-c:a", "aac", "-b:a", "160k",
412	    "-movflags", "+faststart", "-y", outFile
413	  );
414	
415	  log(`ghép ${files.length} clip → ${outFile}`);
416	  await run(FFMPEG, args, { cwd: outDir });
417	
418	  const info = await probe(outFile);
419	  log(`xong: ${path.basename(outFile)} · ${info.dur.toFixed(2)}s · audio=${info.hasAudio ? "có" : "không"}`);
420	  return info;
421	}
422	
423	// ---------- main ----------
424	const scenesFile = path.resolve(opt("scenes", path.join(HERE, "scenes.json")));
425	const cfg = JSON.parse(await fs.readFile(scenesFile, "utf8"));
426	const scenes = cfg.scenes || [];
427	if (!scenes.length) {
428	  console.error(`Không có scene nào trong ${scenesFile}`);
429	  process.exit(1);
430	}
431	
432	const outDir = path.resolve(opt("out-dir", path.join(HERE, "out")));
433	const clipsDir = path.resolve(opt("clips-dir", path.join(outDir, "clips")));
434	const outFile = path.resolve(opt("out-file", path.join(outDir, "roblox_horror_60s.mp4")));
435	const only = String(opt("only", "")).split(",").map((x) => Number(x.trim())).filter(Boolean);
436	const dryRun = flag("dry-run");
437	const force = flag("force");
438	const burnCaptions = flag("burn-captions");
439	const font = opt("font", "Segoe UI");
440	const captionMargin = Math.max(0, Math.round(Number(opt("caption-margin", 240)))) || 0;
441	const jobsFile = path.join(outDir, "jobs.json");
442	
443	const totalSec = scenes.reduce((a, s) => a + Number(s.seconds || 0), 0);
444	log(`kịch bản: ${scenes.length} scene · ${totalSec}s · model ${cfg.model || "agnes-video-2.5-flash"} · ${cfg.size || "720P"} ${cfg.aspectRatio || "9:16"}`);
445	
446	if (cmd === "make" || cmd === "all") {
447	  await make({ key: dryRun ? "" : apiKey(), scenes, clipsDir, jobsFile, only, force, dryRun, cfg });
448	}
449	if (cmd === "concat" || cmd === "all") {
450	  await concat({ scenes, clipsDir, outFile, outDir, burnCaptions, font, captionMargin });
451	}
452	if (!["make", "concat", "all"].includes(cmd)) {
453	  console.error(`Lệnh không hợp lệ: ${cmd}\nDùng: make | concat | all`);
454	  process.exit(1);
455	}
456	