@echo off
cd /d "%~dp0"
set "NODE_EXE=%USERPROFILE%\tools\node\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"
echo Giao dien: http://127.0.0.1:4181
start "" http://127.0.0.1:4181
"%NODE_EXE%" ui_server.mjs
pause
