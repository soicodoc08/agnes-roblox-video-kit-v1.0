#!/usr/bin/env node
/**
 * app.mjs — điểm vào để đóng gói thành 1 file .exe (xem build_exe.bat).
 *   AgnesVideoStudio.exe            -> mở giao diện web (http://127.0.0.1:4181)
 *   AgnesVideoStudio.exe --proxy    -> chạy proxy cho Block Story Studio (nhận thêm --port ...)
 *   AgnesVideoStudio.exe --agnes make|concat ...   -> CLI agnes.mjs (giao diện tự gọi cái này)
 * Dữ liệu (scenes.json, out/) nằm CẠNH file .exe, không nằm trong .exe.
 */
import fs from "node:fs";
import path from "node:path";
import uiHtml from "./ui.html" with { type: "text" };
import defaultScenes from "./scenes.json" with { type: "text" };

const HOME = path.dirname(process.execPath);
process.env.AGNES_HOME = HOME;
process.env.AGNES_SELF = "1";
globalThis.__UI_HTML = uiHtml;

const scenesFile = path.join(HOME, "scenes.json");
if (!fs.existsSync(scenesFile)) fs.writeFileSync(scenesFile, defaultScenes, "utf8");

const mode = process.argv[2];
if (mode === "--agnes") {
  process.argv.splice(2, 1);
  await import("./agnes.mjs");
} else if (mode === "--proxy") {
  process.argv.splice(2, 1);
  await import("./openai_video_proxy.mjs");
} else {
  await import("./ui_server.mjs");
}
