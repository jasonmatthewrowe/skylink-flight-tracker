@echo off
rem Append a collection-progress snapshot to backend\progress.log
cd /d "%~dp0backend"
echo ---------- %DATE% %TIME% ---------->>progress.log
node progress.js >>progress.log 2>&1
