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

## 3. Kết quả

| File | Nội dung |
|---|---|
| `out/clips/scene_01..07.mp4` | 7 clip gốc 720×1280, 8–9s mỗi clip |
| `out/captions.ass` | phụ đề tiếng Việt (Segoe UI) |
| `out/roblox_horror_60s.mp4` | video cuối 60s, 720×1280, 24fps, AAC |

## 4. Tham số hữu ích

| Flag | Tác dụng |
|---|---|
| `--dry-run` | chỉ in prompt, không gọi API |
| `--only 1,3` | chỉ làm scene 1 và 3 |
| `--force` | làm lại clip đã có |
| `--key <key>` | API key (hoặc `AGNES_API_KEY`) |
| `--font "Segoe UI"` | font phụ đề |
| `--out-dir`, `--clips-dir`, `--out-file` | đổi đường dẫn |
| `--scenes <file>` | dùng file kịch bản khác |

## 5. Sửa nội dung

Mọi thứ nằm trong `scenes.json`:

```json
{ "id": 1, "seconds": 8, "caption": "phụ đề tiếng Việt", "prompt": "prompt tiếng Anh cho Agnes" }
```

- `seconds`: 4–12 (Agnes Flash).
- `prompt`: tiếng Anh, mô tả cảnh + chuyển động máy + không khí.
- `caption`: tiếng Việt, burn vào video.
- Tổng `seconds` nên = 60.

## 6. Lỗi thường gặp

| Lỗi | Nguyên nhân / cách sửa |
|---|---|
| `400 size must be 720P` | Agnes chỉ nhận `size: "720P"` + `aspect_ratio: "9:16"` (script đã đúng) |
| `429` | quá 1 video/phút → script tự chờ, không cần làm gì |
| `timeout sau 1200s` | hàng đợi lâu; chạy lại lệnh `make`, clip đã xong vẫn được giữ |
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

Hạn chế:
- **Ảnh tham chiếu bị bỏ qua** (`input_reference`): Agnes Flash chỉ nhận ảnh qua URL công khai → clip là text-to-video thuần, không lấy ảnh scene của app làm khung đầu.
- **Giới hạn 1 video/phút**: app tạo nhiều cảnh liên tiếp có thể gặp lỗi HTTP 429 → đợi ~1 phút rồi bấm lại.
- Proxy chỉ nghe `127.0.0.1`, không mở ra mạng ngoài; key không bị lưu.
- Test proxy không cần key: `node test\test_proxy.mjs` (mock Agnes, không gọi mạng thật).
