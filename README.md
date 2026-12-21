1	# Agnes Video 2.5 Flash → video Roblox horror 60s
2	
3	Bộ script tạo 7 clip AI từ `scenes.json` rồi ghép thành video dọc 60s có phụ đề tiếng Việt.
4	
5	## 1. Lấy API key (free)
6	
7	1. Vào https://platform.agnes-ai.com → đăng ký (email/Google), **không cần thẻ**.
8	2. Mục **API Key** → **Create** → copy ngay (key chỉ hiện 1 lần).
9	
10	Giới hạn bản free: **1 video/phút**, video $0/giây là **promo có thời hạn**, độ phân giải **720P**.
11	Muốn 1080p free thì phải dùng provider khác (CogVideoX-Flash) — script này không hỗ trợ.
12	
13	## 2. Chạy
14	
15	```powershell
16	$node = "$env:USERPROFILE\tools\node\node.exe"
17	cd "$env:USERPROFILE\OneDrive\Documents\Default Project\roblox-horror-2am\agnes"
18	
19	# xem trước prompt, không tốn credit
20	& $node .\agnes.mjs make --dry-run
21	
22	# tạo + tải clip (resume được: clip đã có sẽ bỏ qua)
23	& $node .\agnes.mjs make --key agnes_xxx
24	
25	# ghép + chèn phụ đề tiếng Việt
26	& $node .\agnes.mjs concat --burn-captions
27	```
28	
29	Hoặc một lệnh: `& $node .\agnes.mjs all --key agnes_xxx --burn-captions`
30	
31	Key cũng có thể đặt qua biến môi trường:
32	
33	```powershell
34	$env:AGNES_API_KEY = "agnes_xxx"
35	```
36	
37	> Nên dùng biến môi trường thay vì `--key`: tham số dòng lệnh nằm lại trong lịch sử shell.
38	
39	**Resume không tốn quota:** mỗi job vừa tạo được ghi ngay vào `out/jobs.json` (chỉ có `video_id`, không có API key). Nếu script bị tắt, mất mạng hoặc timeout giữa lúc render, chạy lại cùng lệnh `make` sẽ poll tiếp job cũ thay vì tạo job mới. Nếu bạn sửa `prompt`/`seconds` của một scene thì job cũ của scene đó bị bỏ và tạo job mới.
40	
41	## 3. Kết quả
42	
43	| File | Nội dung |
44	|---|---|
45	| `out/jobs.json` | job đang render dở (tự xóa khi clip tải xong) |
46	| `out/clips/scene_01..07.mp4` | 7 clip gốc 720×1280, 8–9s mỗi clip |
47	| `out/captions.ass` | phụ đề tiếng Việt (Segoe UI) |
48	| `out/roblox_horror_60s.mp4` | video cuối 60s, 720×1280, 24fps, AAC |
49	
50	## 4. Tham số hữu ích
51	
52	| Flag | Tác dụng |
53	|---|---|
54	| `--dry-run` | chỉ in prompt, không gọi API |
55	| `--only 1,3` | chỉ làm scene 1 và 3 |
56	| `--force` | làm lại clip đã có |
57	| `--key <key>` | API key (hoặc `AGNES_API_KEY`) |
58	| `--font "Segoe UI"` | font phụ đề |
59	| `--caption-margin 240` | khoảng cách phụ đề tới đáy khung (px trên 1280). Mặc định 240 để không bị nút/mô tả của TikTok/Shorts che |
60	| `--out-dir`, `--clips-dir`, `--out-file` | đổi đường dẫn |
61	| `--scenes <file>` | dùng file kịch bản khác |
62	
63	## 5. Sửa nội dung
64	
65	Mọi thứ nằm trong `scenes.json`:
66	
67	```json
68	{ "id": 1, "seconds": 8, "caption": "phụ đề tiếng Việt", "prompt": "prompt tiếng Anh cho Agnes" }
69	```
70	
71	- `seconds`: 4–12 (Agnes Flash).
72	- `prompt`: tiếng Anh, mô tả cảnh + chuyển động máy + không khí.
73	- `caption`: tiếng Việt, burn vào video. Câu dài tự xuống dòng. Có thể là **mảng** các dòng ngắn, hiện lần lượt (chia đều thời lượng clip, có fade), giữ người xem tốt hơn một dòng đứng yên 8–9s:
74	  `"caption": ["2:58 sáng.", "Ai nhắn giờ này?"]`
75	- Tổng `seconds` nên = 60.
- `character` (tùy chọn, cấp cao nhất của file): mô tả nhân vật cố định (ví dụ: "Teenage Roblox avatar, blocky R15, smooth plastic toy look, gray hoodie..."). Nội dung này sẽ được chèn vào đầu prompt của **mọi cảnh** để Agnes giữ đồng nhất hình dáng nhân vật, giảm tình trạng nhân vật "trôi" giữa các clip.
76	
77	## 6. Lỗi thường gặp
78	
79	| Lỗi | Nguyên nhân / cách sửa |
80	|---|---|
81	| `400 size must be 720P` | Agnes chỉ nhận `size: "720P"` + `aspect_ratio: "9:16"` (script đã đúng) |
82	| `429` | quá 1 video/phút → script tự chờ, không cần làm gì |
83	| `timeout sau 1200s` | hàng đợi lâu; chạy lại lệnh `make`: clip đã xong được giữ, job đang render được poll tiếp (không tạo job mới) |
84	| `thiếu clip` | chưa chạy `make`, hoặc dùng sai `--clips-dir` |
85	| Phụ đề lỗi dấu | đổi `--font "Arial"` hoặc kiểm tra font Segoe UI |
| Nhân vật khác nhau giữa các cảnh | Agnes render từng clip độc lập. Thêm trường `character` vào `scenes.json` (xem mục 5) để khóa mô tả nhân vật, rồi chạy lại `--force` các cảnh không đồng nhất |
86	
87	## 7. Lưu ý
88	
89	- Đây là API **text-to-video**: nhân vật Roblox có thể trôi giữa các cảnh (mỗi clip render độc lập). Prompt đã khóa style "blocky R15, plastic toy look" nhưng vẫn nên xem lại từng clip.
90	- Không có thoại tiếng Việt từ model — phụ đề + nhạc nền là cách duy nhất giữ tiếng Việt.
91	- Video không watermark (bản free hiện tại).
92	
93	## 8. Dùng trong Block Story Studio (`BlockStoryStudio.exe`)
94	
95	App gọi video theo chuẩn OpenAI Videos gốc (**multipart** `POST /v1/videos` → `GET /v1/videos/{id}` → `GET /v1/videos/{id}/content`) nên **không cắm thẳng Agnes được**. Chạy proxy `openai_video_proxy.mjs` để dịch qua lại:
96	
97	1. Double-click **`start_proxy.bat`** (hoặc `node openai_video_proxy.mjs`) — giữ cửa sổ đen mở trong lúc render.
98	2. Trong app → Cài đặt → **3. Model tạo video AI**:
99	
100	| Ô | Giá trị |
101	|---|---|
102	| Nhà cung cấp | OpenAI Video / tương thích (Sora) |
103	| Base URL | `http://127.0.0.1:4180/v1` |
104	| API key | key Agnes thật (`platform.agnes-ai.com`) |
105	| Model tạo video | `agnes-video-2.5-flash` (để `sora-2` cũng được, proxy tự đổi) |
106	| Độ phân giải | 720x1280 (dọc 9:16) |
107	
108	3. Bấm **Lưu cài đặt** rồi tạo video. Proxy tự đổi `sora-2`+`720x1280` → model `agnes-video-2.5-flash`, `size: 720P`, `aspect_ratio: 9:16`, rồi trả MP4 về cho app.
109	
110	**Hàng đợi (giới hạn 1 video/phút):** app tạo nhiều cảnh liên tiếp không còn gặp lỗi 429. Nếu chưa có job nào gửi trong ~62s gần đây, proxy gửi ngay và trả id thật của Agnes. Nếu không (hoặc Agnes trả 429), proxy nhận job ngay với id nội bộ `q_...` và status `queued`, rồi tự gửi lên Agnes lần lượt cách nhau ~62s, tự thử lại khi gặp 429. App cứ poll như bình thường. Chỉnh bằng `--min-interval <ms>` (mặc định 62000) và `--retry-delay <ms>` (mặc định 60000).
111	
112	Hạn chế:
113	- **Ảnh tham chiếu bị bỏ qua** (`input_reference`): Agnes Flash chỉ nhận ảnh qua URL công khai → clip là text-to-video thuần, không lấy ảnh scene của app làm khung đầu.
114	- Với N cảnh, cảnh cuối chỉ được gửi sau khoảng (N−1) phút — đó là giới hạn của bản free, proxy chỉ giúp app không bị lỗi. Nếu app có timeout poll ngắn thì tăng timeout trong app.
115	- Proxy chỉ nghe `127.0.0.1`, không mở ra mạng ngoài. **Key không bao giờ được ghi ra đĩa**: job đang chờ trong hàng đợi giữ key trong RAM tới lúc gửi đi. `out/proxy_jobs.json` chỉ lưu `id nội bộ → id Agnes` để poll tiếp được sau khi khởi động lại proxy (tắt bằng `--state-file none`). Job còn đang chờ trong hàng đợi (chưa gửi lên Agnes) thì mất khi tắt proxy — hãy tạo lại.
116	
117	Test (không cần key, mock Agnes, không gọi mạng thật):
118	
119	```powershell
120	node test\test_proxy.mjs   # proxy: chuyển đổi tham số, hàng đợi, 429, khôi phục sau restart
121	node test\test_make.mjs    # agnes.mjs: resume job, jobs.json, phụ đề (cần ffmpeg)
122	```
123	