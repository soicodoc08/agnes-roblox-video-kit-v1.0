@echo off
rem Build AgnesVideoStudio.exe (cần Node.js/npm; không cần cài gì thêm, bun được tải qua npm).
cd /d "%~dp0"
if not exist dist mkdir dist
call npx --yes bun@1.5.0 build --compile --target=bun-windows-x64 app.mjs --outfile dist\AgnesVideoStudio.exe
if errorlevel 1 (echo Build that bai & pause & exit /b 1)
echo.
echo Xong: dist\AgnesVideoStudio.exe
pause
