# Agnes Video 2.5 Flash → video Roblox horror 60s

Bộ script tạo 7 clip AI từ `scenes.json` rồi ghép thành video dọc 60s có phụ đề tiếng Việt.

## 1. Lấy API key (free)

1. Vào https://platform.agnes-ai.com → đăng ký (email/Google), **không cần thẻ**.
2. Mục **API Key** → **Create** → copy ngay (key chỉ hiện 1 lần).

Giới hạn bản free: **1 video/phút**, video $0/giây là **promo có thời hạn**, độ phân giải **720P**.
Muốn 1080p free thì phải dùng provider khác (CogVideoX-Flash) — script này không hỗ trợ.

## 2. Chạy

```powershell
$node = "$env:USERPROFILE\tools\node\node.exe"
cd "$env:USERPROFILE\OneDrive\Documents\Default Project\roblox-horror-2am\agnes"

# xem trước prompt, không tốn credit
& $node .\agnes.mjs make --dry-run

# tạo + tải clip (resume được: clip đã có sẽ bỏ qua)
& $node .\agnes.mjs make --key agnes_xxx

# ghép + chèn phụ đề tiếng Việt
& $node .\agnes.mjs concat --burn-captions
```

Hoặc một lệnh: `& $node .\agnes.mjs all --key agnes_xxx --burn-captions`

Key cũng có thể đặt qua biến môi trường:

```powershell
$env:AGNES_API_KEY = "agnes_xxx"
```

> Nên dùng biến môi trường thay vì `--key`: tham số dòng lệnh nằm lại trong lịch sử shell.

**Resume không tốn quota:** mỗi job vừa tạo được ghi ngay vào `out/jobs.json` (chỉ có `video_id`, không có API key). Nếu script bị tắt, mất mạng hoặc timeout giữa lúc render, chạy lại cùng lệnh `make` sẽ poll tiếp job cũ thay vì tạo job mới. Nếu bạn sửa `prompt`/`seconds` của một scene thì job cũ của scene đó bị bỏ và tạo job mới.

**Làm lại không mất bản cũ:** `--force` không còn ghi đè clip cũ. Bản cũ được cất vào `out/clips/takes/scene_03.t1.mp4`, `t2`, … (giữ tối đa 5 bản mỗi cảnh, đổi bằng `--keep-takes`; `0` = không giữ như trước). Clip mới chỉ thay bản cũ sau khi tải xong và đọc được, nên tải lỗi thì bản cũ còn nguyên.

```powershell
& $node .\agnes.mjs takes                      # liệt kê các bản cũ
& $node .\agnes.mjs restore --only 3           # quay lại bản cũ mới nhất của cảnh 3
& $node .\agnes.mjs restore --only 3 --take 1  # quay lại đúng bản t1
```

`restore` là đổi chỗ: bản đang dùng được cất thành một bản cũ mới, không mất bản nào.

**Kiểm tra clip:** mỗi clip tải về được kiểm tra ngay (file hỏng thì bị loại và job được giữ để tải lại). Muốn kiểm tra các clip đã có: `& $node .\agnes.mjs check` (thêm `--only 1,3` để chọn cảnh). Lệnh in thời lượng, kích thước và số giây khung đen / đứng hình của từng cảnh, kèm cảnh báo khi quá nửa clip như vậy. Đây chỉ là heuristic: cảnh kinh dị tối là bình thường, "đen" ở đây là gần như toàn bộ khung hình đen. Cảnh báo không làm lệnh thất bại; chỉ file hỏng hoặc thiếu clip mới khiến `check` trả mã lỗi 1.

## 3. Kết quả

| File | Nội dung |
|---|---|
| `out/jobs.json` | job đang render dở (tự xóa khi clip tải xong) |
| `out/clips/takes/` | các bản cũ của clip, được giữ khi làm lại bằng `--force` |
| `out/clips/scene_01..07.mp4` | 7 clip gốc 720×1280, 8–9s mỗi clip |
| `out/captions.ass` | phụ đề tiếng Việt (Segoe UI) |
| `out/roblox_horror_60s.mp4` | video cuối 60s, 720×1280, 24fps, AAC |

## 4. Tham số hữu ích

| Flag | Tác dụng |
|---|---|
| `--dry-run` | chỉ in prompt, không gọi API |
| `--only 1,3` | chỉ làm scene 1 và 3 |
| `--force` | làm lại clip đã có (bản cũ được giữ trong `out/clips/takes/`) |
| `--keep-takes 5` | số bản cũ giữ lại mỗi cảnh; `0` = không giữ |
| `--take N` | dùng với `restore`: quay lại đúng bản `tN` (mặc định bản mới nhất) |
| `--key <key>` | API key (hoặc `AGNES_API_KEY`) |
| `--request-timeout 30000` | timeout mỗi request tới Agnes (ms). Tạo job bị treo thì không tự thử lại để tránh tạo trùng |
| `--font "Segoe UI"` | font phụ đề |
| `--caption-margin 240` | khoảng cách phụ đề tới đáy khung (px trên 1280). Mặc định 240 để không bị nút/mô tả của TikTok/Shorts che |
| `--out-dir`, `--clips-dir`, `--out-file` | đổi đường dẫn |
| `--scenes <file>` | dùng file kịch bản khác |

## 5. Sửa nội dung

Mọi thứ nằm trong `scenes.json`:

```json
{ "id": 1, "seconds": 8, "caption": "phụ đề tiếng Việt", "prompt": "prompt tiếng Anh cho Agnes" }
```

- `seconds`: 4–12 (Agnes Flash).
- `prompt`: tiếng Anh, mô tả cảnh + chuyển động máy + không khí.
- `caption`: tiếng Việt, burn vào video. Câu dài tự xuống dòng. Có thể là **mảng** các dòng ngắn, hiện lần lượt (chia đều thời lượng clip, có fade), giữ người xem tốt hơn một dòng đứng yên 8–9s:
  `"caption": ["2:58 sáng.", "Ai nhắn giờ này?"]`
- Tổng `seconds` nên = 60.

## 6. Lỗi thường gặp

| Lỗi | Nguyên nhân / cách sửa |
|---|---|
| `400 size must be 720P` | Agnes chỉ nhận `size: "720P"` + `aspect_ratio: "9:16"` (script đã đúng) |
| `429` | quá 1 video/phút → script tự chờ, không cần làm gì |
| `timeout sau 1200s` | hàng đợi lâu; chạy lại lệnh `make`: clip đã xong được giữ, job đang render được poll tiếp (không tạo job mới) |
| `clip tải về bị hỏng` | file Agnes trả về không đọc được. Job vẫn được giữ: chạy lại `make` để tải lại; nếu vẫn hỏng thì `make --force` (tạo job mới, tốn quota) |
| `không có phản hồi từ ... sau 30s` | Agnes không trả lời. Khi đang poll thì script tự thử lại vài lần; khi tạo job thì dừng (job có thể đã được tạo), chạy lại `make` nếu muốn thử lại |
| `thiếu clip` | chưa chạy `make`, hoặc dùng sai `--clips-dir` |
| Phụ đề lỗi dấu | đổi `--font "Arial"` hoặc kiểm tra font Segoe UI |

## 7. Lưu ý

- Đây là API **text-to-video**: nhân vật Roblox có thể trôi giữa các cảnh (mỗi clip render độc lập). Prompt đã khóa style "blocky R15, plastic toy look" nhưng vẫn nên xem lại từng clip.
- Không có thoại tiếng Việt từ model — phụ đề + nhạc nền là cách duy nhất giữ tiếng Việt.
- Video không watermark (bản free hiện tại).

## 8. Dùng trong Block Story Studio (`BlockStoryStudio.exe`)

App gọi video theo chuẩn OpenAI Videos gốc (**multipart** `POST /v1/videos` → `GET /v1/videos/{id}` → `GET /v1/videos/{id}/content`) nên **không cắm thẳng Agnes được**. Chạy proxy `openai_video_proxy.mjs` để dịch qua lại:

1. Double-click **`start_proxy.bat`** (hoặc `node openai_video_proxy.mjs`) — giữ cửa sổ đen mở trong lúc render.
2. Trong app → Cài đặt → **3. Model tạo video AI**:

| Ô | Giá trị |
|---|---|
| Nhà cung cấp | OpenAI Video / tương thích (Sora) |
| Base URL | `http://127.0.0.1:4180/v1` |
| API key | key Agnes thật (`platform.agnes-ai.com`) |
| Model tạo video | `agnes-video-2.5-flash` (để `sora-2` cũng được, proxy tự đổi) |
| Độ phân giải | 720x1280 (dọc 9:16) |

3. Bấm **Lưu cài đặt** rồi tạo video. Proxy tự đổi `sora-2`+`720x1280` → model `agnes-video-2.5-flash`, `size: 720P`, `aspect_ratio: 9:16`, rồi trả MP4 về cho app.

**Hàng đợi (giới hạn 1 video/phút):** app tạo nhiều cảnh liên tiếp không còn gặp lỗi 429. Nếu chưa có job nào gửi trong ~62s gần đây, proxy gửi ngay và trả id thật của Agnes. Nếu không (hoặc Agnes trả 429), proxy nhận job ngay với id nội bộ `q_...` và status `queued`, rồi tự gửi lên Agnes lần lượt cách nhau ~62s, tự thử lại khi gặp 429. App cứ poll như bình thường. Chỉnh bằng `--min-interval <ms>` (mặc định 62000) và `--retry-delay <ms>` (mặc định 60000).

**Độ bền:**
- **Timeout:** mọi request lên Agnes có timeout (`--upstream-timeout <ms>`, mặc định 30000) nên Agnes treo không làm kẹt proxy. Timeout khi *tạo* job thì không tự thử lại (job có thể đã được tạo, thử lại sẽ tạo trùng và tốn quota); app nhận lỗi 504.
- **Hủy job:** `DELETE /v1/videos/{id}` hủy job đang xếp hàng. Job đã gửi lên Agnes thì proxy chỉ quên nó (không gọi API hủy phía Agnes).
- **Job mồ côi:** job còn xếp hàng mà app không hỏi trạng thái trong `--orphan-timeout <ms>` (mặc định 600000 = 10 phút, `0` = tắt) bị bỏ, để đóng app không làm proxy vẫn gửi job lên Agnes và tốn quota.
- **Tỉ lệ khung hình:** `size` bất kỳ được đổi về tỉ lệ Agnes hỗ trợ gần nhất (21:9, 16:9, 4:3, 1:1, 3:4, 9:16). Ví dụ `1024x1792` → `9:16`.

Hạn chế:
- **Ảnh tham chiếu bị bỏ qua** (`input_reference`): Agnes Flash chỉ nhận ảnh qua URL công khai → clip là text-to-video thuần, không lấy ảnh scene của app làm khung đầu.
- Với N cảnh, cảnh cuối chỉ được gửi sau khoảng (N−1) phút — đó là giới hạn của bản free, proxy chỉ giúp app không bị lỗi. Nếu app có timeout poll ngắn thì tăng timeout trong app.
- Proxy chỉ nghe `127.0.0.1`, không mở ra mạng ngoài. **API key không bao giờ được ghi ra đĩa**: job đang chờ giữ key trong RAM tới lúc gửi đi. `out/proxy_jobs.json` lưu `id nội bộ → id Agnes` cho job đã gửi, và **nội dung yêu cầu (prompt, model, seconds…)** cho job còn chờ, nên file này chứa kịch bản của bạn (tắt bằng `--state-file none`). Sau khi khởi động lại proxy, job còn chờ tiếp tục khi app hỏi trạng thái lần kế tiếp (proxy lấy lại key từ chính request đó). Nếu app không hỏi lại trong `--orphan-timeout` thì job bị bỏ.

Test (không cần key, mock Agnes, không gọi mạng thật; cần Node 18+ và ffmpeg/ffprobe trong PATH):

```powershell
npm test                   # chạy cả hai bộ dưới đây
node test\test_proxy.mjs   # proxy: chuyển đổi tham số, tỉ lệ khung hình, hàng đợi, 429, treo, hủy job, restart
node test\test_make.mjs    # agnes.mjs: resume, timeout, phụ đề, phiên bản clip, kiểm tra clip, clip hỏng
```

GitHub Actions (`.github/workflows/test.yml`) chạy `npm test` cho mỗi push vào `main` và mỗi pull request.
