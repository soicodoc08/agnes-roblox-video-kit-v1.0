@echo off
cd /d "%~dp0"
set "NODE_EXE=%USERPROFILE%\tools\node\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"
echo Starting Agnes proxy on http://127.0.0.1:4180/v1 ...
echo Keep this window open while Block Story Studio renders video.
"%NODE_EXE%" openai_video_proxy.mjs --port 4180
pause
