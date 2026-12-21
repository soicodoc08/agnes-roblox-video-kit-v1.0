# Agnes Video 2.5 Flash → video Roblox horror 60s

Bộ script tạo 7 clip AI từ `scenes.json` rồi ghép thành video dọc 60s có phụ đề tiếng Việt.

- CLI: `agnes.mjs` + `clip_meta.mjs` dùng chung (cần Node 18+ và `ffmpeg`/`ffprobe` trong PATH).
- Giao diện web: `ui_server.mjs` + `ui.html` (sửa kịch bản, mô tả nhân vật, tạo/ghép video, cảnh báo clip cũ, xóa clip/cảnh, dọn clip mồ côi, reset có sao lưu vào `out/trash/`).
- App đóng gói: `app.mjs` build bằng Bun (tự gói cả `clip_meta.mjs`); chạy trực tiếp bằng Node cần **Node 20.10+** vì dùng `import ... with { type: "text" }`. `package.json` đặt `engines.node >= 18` cho CLI/UI/test; riêng `app.mjs` vẫn cần 20.10+.
- Khi chép thủ công bộ script, nhớ chép kèm `clip_meta.mjs` (chứa hàm ghép `character` vào prompt, tính chữ ký clip, đọc/ghi metadata và ghi JSON atomic).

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

Giao diện web cục bộ:

```powershell
node ui_server.mjs
# mở http://127.0.0.1:4181
```

Trên giao diện:
- Ô **Mô tả nhân vật cố định** tự lưu vào `character` sau ~0,9s ngừng gõ.
- **Tạo video** / **Chỉ ghép lại** / **Làm lại cả clip đã có** / **Chèn phụ đề** / **Màu kinh dị** (bật/tắt `--no-grade`).
- **Clip cũ — cần tạo lại:** khi sửa `prompt`, `seconds`, `character` (hoặc `model`/`size`/`aspectRatio` trong `scenes.json`) của cảnh đã có clip, badge cảnh chuyển thành **clip cũ — cần tạo lại** (viền vàng, tooltip lý do), kèm dải cảnh báo `⚠ Có N clip cũ…`. Bấm **Tạo video** / **Chỉ ghép lại** sẽ hỏi xác nhận trước khi làm lại/ghép với clip cũ; **Tạo lại** ở từng cảnh luôn render lại cảnh đó.
- **Xóa clip** ở từng cảnh chuyển clip + `.part` + metadata của cảnh đó vào `out/trash/` (không tự ghép lại video cuối); confirm ghi rõ số clip sẽ mất.
- **Xóa cảnh** tự lưu `scenes.json` (giữ nguyên `id` cảnh còn lại), không cho xóa cảnh cuối cùng; trước khi ghi đè sẽ sao lưu `scenes.json` vào `out/trash/`, clip mồ côi của cảnh bị xóa cũng được chuyển vào `out/trash/`; confirm nêu rõ số clip sẽ mất.
- **Dọn clip không dùng** (có confirm số file) chuyển các file `scene_<id>.mp4(.part/.meta.json)` không còn `id` trong `scenes.json` vào `out/trash/`.
- **Reset** (confirm nêu rõ số clip, job, video cuối) chuyển toàn bộ clip + metadata, `jobs.json`, `captions.ass`, video cuối vào `out/trash/`, xóa log; giữ nguyên `scenes.json`. Có thể khôi phục thủ công hoặc xóa hẳn thư mục `out/trash/` khi không cần.
- **Viết kịch bản bằng AI** (confirm nêu số clip cũ sẽ mất) thay kịch bản hiện tại: sao lưu `scenes.json` cũ vào `out/trash/`, chuyển toàn bộ clip cũ + job vào `out/trash/` để tránh gắn nhầm clip.
- **Khóa API mặc định chỉ lưu tạm trong phiên trình duyệt** (`sessionStorage`, dạng văn bản **không mã hóa**, mất khi đóng tab). Chỉ khi tích **“Ghi nhớ trên máy này”** trong hộp Cài đặt mới lưu lâu dài vào `localStorage`; bỏ tích sẽ chuyển lại `sessionStorage` và xóa khỏi `localStorage`. Nút **Xóa khóa đã lưu** xóa `bs_cfg` khỏi cả hai storage và key trong RAM. Không dùng trên máy công cộng.

Key cũng có thể đặt qua biến môi trường:

```powershell
$env:AGNES_API_KEY = "agnes_xxx"
```

> Nên dùng biến môi trường thay vì `--key`: tham số dòng lệnh nằm lại trong lịch sử shell.

**Resume không tốn quota:** mỗi job vừa tạo được ghi ngay vào `out/jobs.json` (chỉ có `video_id` + chữ ký kịch bản, không có API key). Nếu script bị tắt, mất mạng hoặc timeout giữa lúc render, chạy lại cùng lệnh `make` sẽ poll tiếp job cũ thay vì tạo job mới. Nếu bạn sửa `prompt`/`seconds`/`character` của một scene thì job cũ của scene đó bị bỏ và tạo job mới.

**Clip cũ (stale):** mỗi clip tải xong có file metadata cạnh clip `out/clips/scene_XX.mp4.meta.json` (chứa chữ ký `sig` của prompt sau khi ghép `character`, `seconds`, `model`, `size`, `aspectRatio`; không chứa API key). Khi chữ ký hiện tại khác metadata (hoặc clip từ bản cũ thiếu metadata), clip được coi là **cũ**:
- `agnes.mjs make` mặc định **giữ clip cũ, chỉ cảnh báo** và không tự tốn thêm quota; `make --force-stale` chỉ làm lại các clip cũ (clip còn mới được bỏ qua); `make --force` làm lại tất cả.
- `agnes.mjs concat` in cảnh báo cho từng cảnh có clip cũ trước khi ghép.
- Giao diện hiển thị badge **clip cũ — cần tạo lại** + dải cảnh báo; bấm **Tạo video** sẽ hỏi có làm lại các clip cũ không, **Chỉ ghép lại** sẽ hỏi xác nhận trước khi ghép với clip cũ.

## 3. Kết quả

| File | Nội dung |
|---|---|
| `out/jobs.json` | job đang render dở (tự xóa khi clip tải xong) |
| `out/clips/scene_01..07.mp4` | 7 clip gốc 720×1280, 8–9s mỗi clip |
| `out/clips/scene_XX.mp4.meta.json` | metadata/chữ ký clip để phát hiện clip cũ (không có API key) |
| `out/trash/<thời-gian>-<lý-do>/` | bản sao lưu file bị reset/xóa/AI ghi đè (có thể khôi phục thủ công) |
| `out/captions.ass` | phụ đề tiếng Việt (Segoe UI) |
| `out/roblox_horror_60s.mp4` | video cuối 60s, 720×1280, 24fps, AAC |

## 4. Tham số hữu ích

| Flag | Tác dụng |
|---|---|
| `--dry-run` | chỉ in prompt, không gọi API |
| `--only 1,3` | chỉ làm scene 1 và 3 |
| `--force` | làm lại tất cả clip đã có |
| `--force-stale` | chỉ làm lại clip cũ (chữ ký khác kịch bản/cài đặt hiện tại), giữ clip còn mới |
| `--key <key>` | API key (hoặc `AGNES_API_KEY`) |
| `--font "Segoe UI"` | font phụ đề |
| `--caption-margin 240` | khoảng cách phụ đề tới đáy khung (px). Mặc định 18.75% chiều cao (240 trên 1280) để không bị nút/mô tả của TikTok/Shorts che |
| `--no-grade` | tắt color grade "kinh dị" khi ghép (mặc định bật) |
| `--out-dir`, `--clips-dir`, `--out-file` | đổi đường dẫn |
| `--scenes <file>` | dùng file kịch bản khác |

## 5. Sửa nội dung

Mọi thứ nằm trong `scenes.json`:

```json
{ "id": 1, "seconds": 8, "caption": "phụ đề tiếng Việt", "prompt": "prompt tiếng Anh cho Agnes" }
```

- `id`: số dương duy nhất, ổn định cho từng cảnh. Clip lưu theo `id` (`out/clips/scene_<id>.mp4`); giao diện giữ nguyên `id` khi xóa cảnh và tự cấp `id` mới khi thêm cảnh. Đừng sửa `id` tùy ý nếu đang có clip cũ.
- `seconds`: 4–12 (Agnes Flash).
- `prompt`: tiếng Anh, mô tả cảnh + chuyển động máy + không khí.
- `caption`: tiếng Việt, burn vào video. Câu dài tự xuống dòng. Có thể là **mảng** các dòng ngắn, hiện lần lượt (chia đều thời lượng clip, có fade), giữ người xem tốt hơn một dòng đứng yên 8–9s:
  `"caption": ["2:58 sáng.", "Ai nhắn giờ này?"]`
  Ngoặc nhọn `{ }` trong caption bị loại bỏ để tránh libass hiểu nhầm thành thẻ định dạng.
- Tổng `seconds` nên = 60.
- `character` (tùy chọn, cấp cao nhất của file): mô tả nhân vật cố định (ví dụ: "Teenage Roblox avatar, blocky R15, smooth plastic toy look, gray hoodie..."). Khi gửi Agnes, nội dung này được **chèn vào đầu prompt** của mọi cảnh, nhưng bỏ qua các mệnh đề (tách theo `, ; .` hoặc xuống dòng) đã có nguyên văn trong prompt cảnh (so khớp không phân biệt hoa/thường/dấu câu) để tránh lặp style. Ví dụ prompt đã có "blocky R15" và "gray hoodie" thì chỉ phần còn thiếu của `character` được chèn.
- Đổi `character` làm job đang render dở không còn khớp chữ ký nên job đó bị tạo lại. **Clip đã tải xong không bị tự xóa** mà được đánh dấu là clip cũ (stale): bấm **Tạo lại** ở từng cảnh (hoặc **Tạo video** rồi xác nhận làm lại clip cũ), hay chạy `agnes.mjs make --force-stale`, để render lại theo mô tả mới. Quy tắc tương tự khi đổi `prompt`/`seconds`/`size`/`aspectRatio`/`model` của cảnh đã có clip.
- `prompt` của giao diện/AI viết kịch bản cũng được ghép `character` theo cùng quy tắc khi gửi Agnes; AI viết kịch bản nhận `character` trong system prompt để giữ nhân vật nhất quán.
- Các khóa cấp cao nhất khác: `aspectRatio` (`9:16` mặc định → 720×1280; `16:9` → 1280×720; `1:1` → 720×720; `4:5` → 720×900), `fps` (mặc định 24), `size` (`720P`), `model`, `title`.

## 6. An toàn dữ liệu

- **Chuyển vào `out/trash/` thay vì xóa thẳng:** Reset, xóa clip, xóa cảnh (clip mồ côi), dọn clip không dùng và AI viết kịch bản mới đều chuyển file bị bỏ vào `out/trash/<timestamp>-<lý-do>/` (giữ nguyên tên file). Muốn khôi phục, chép file từ đó lại `out/` hoặc `out/clips/`; muốn dọn hẳn thì xóa thư mục `out/trash/`.
- **Sao lưu `scenes.json` trước khi ghi đè:** xóa cảnh và AI viết kịch bản mới gọi `POST /api/backup-scenes` để chép bản `scenes.json` hiện tại vào `out/trash/<timestamp>-<lý-do>/scenes.json`. Nếu bước sao lưu lỗi, giao diện dừng thao tác và giữ nguyên kịch bản cũ.
- **Ghi atomic:** `scenes.json`, `jobs.json` và metadata clip được ghi ra file tạm cùng thư mục rồi `rename` đè lên file thật, tránh file bị cắt cụt nếu tiến trình bị tắt đột ngột. Clip tải về cũng ghi `.part` rồi mới đổi tên, sau đó kiểm tra bằng `ffprobe`.
- **Xác nhận rõ số lượng:** hộp thoại xác nhận của xóa clip/xóa cảnh/dọn clip/AI viết kịch bản/Reset nêu rõ số clip, job hoặc file sẽ bị chuyển vào `out/trash/` trước khi thực hiện.

## 7. Lỗi thường gặp

| Lỗi | Nguyên nhân / cách sửa |
|---|---|
| `400 size must be 720P` | Agnes chỉ nhận `size: "720P"` + `aspect_ratio: "9:16"` (script đã đúng) |
| `429` | quá 1 video/phút → script tự chờ, không cần làm gì |
| `timeout sau 1200s` | hàng đợi lâu; chạy lại lệnh `make`: clip đã xong được giữ, job đang render được poll tiếp (không tạo job mới) |
| `thiếu clip` | chưa chạy `make`, hoặc dùng sai `--clips-dir` |
| Phụ đề lỗi dấu | đổi `--font "Arial"` hoặc kiểm tra font Segoe UI |
| Nhân vật khác nhau giữa các cảnh | Agnes render từng clip độc lập. Thêm trường `character` vào `scenes.json` (xem mục 5) để khóa mô tả nhân vật, rồi chạy lại `--force` các cảnh không đồng nhất |

## 8. Lưu ý

- Đây là API **text-to-video**: nhân vật Roblox có thể trôi giữa các cảnh (mỗi clip render độc lập). Prompt đã khóa style "blocky R15, plastic toy look" nhưng vẫn nên xem lại từng clip.
- Không có thoại tiếng Việt từ model. Pipeline này chỉ chèn **phụ đề** (không tạo thoại, không có nhạc nền); muốn có nhạc nền/thoại thì cần hậu kỳ thêm.
- Video không watermark (bản free hiện tại).

## 9. Dùng trong Block Story Studio (`BlockStoryStudio.exe`)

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

Hạn chế:
- **Ảnh tham chiếu bị bỏ qua** (`input_reference`): Agnes Flash chỉ nhận ảnh qua URL công khai → clip là text-to-video thuần, không lấy ảnh scene của app làm khung đầu.
- Với N cảnh, cảnh cuối chỉ được gửi sau khoảng (N−1) phút — đó là giới hạn của bản free, proxy chỉ giúp app không bị lỗi. Nếu app có timeout poll ngắn thì tăng timeout trong app.
- Proxy chỉ nghe `127.0.0.1`, không mở ra mạng ngoài. **Key không bao giờ được ghi ra đĩa**: job đang chờ trong hàng đợi giữ key trong RAM tới lúc gửi đi. `out/proxy_jobs.json` chỉ lưu `id nội bộ → id Agnes` để poll tiếp được sau khi khởi động lại proxy (tắt bằng `--state-file none`). Job còn đang chờ trong hàng đợi (chưa gửi lên Agnes) thì mất khi tắt proxy — hãy tạo lại.

Test (không cần key thật; mock Agnes/LLM, không gọi mạng thật):

```powershell
npm ci                            # cài Playwright cho test E2E
npx playwright install chromium   # tải Chromium (một lần)

node test\test_proxy.mjs   # proxy: chuyển đổi tham số, hàng đợi, 429, khôi phục sau restart
node test\test_ui.mjs      # ui.html syntax + ui_server: character, id ổn định, clip cũ, atomic, backup/trash, cleanup, reset
node test\test_prompt.mjs  # scenePrompt: chống lặp mệnh đề character, khác hoa/thường/dấu câu
node test\test_make.mjs    # agnes.mjs: resume job, metadata clip, --force-stale, cảnh báo concat, phụ đề (cần ffmpeg/ffprobe)
node test\test_e2e.mjs     # Playwright E2E: clip cũ/confirm/trash/backup, autosave, key sessionStorage + Ghi nhớ, AI script, cleanup, reset, xóa khóa
```

Hoặc dùng npm scripts:

- `npm run check` — `node --check` các file chính.
- `npm run test:fast` — proxy + UI (character, id, clip cũ, atomic, trash, backup) + prompt (không cần ffmpeg/Playwright browser).
- `npm test` — check + test:fast + `test_make.mjs` (cần ffmpeg/ffprobe; kiểm tra resume, metadata clip, `--force-stale`, cảnh báo concat, phụ đề).
- `npm run test:e2e` — Playwright E2E (cần `npm ci` + Chromium; kiểm tra badge/cảnh báo clip cũ, confirm số clip, trashed files, sao lưu `scenes.json`, key mặc định `sessionStorage` + tùy chọn Ghi nhớ).
- `npm run test:all` — `npm test` + E2E.

CI [`.github/workflows/test.yml`](.github/workflows/test.yml) tự cài ffmpeg, npm dependencies, Chromium rồi chạy toàn bộ các test trên khi push/PR.
