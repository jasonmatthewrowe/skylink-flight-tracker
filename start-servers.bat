@echo off
set PROJECT=%~dp0

echo Starting SkyLink Flight Tracker...
echo.

start "Flight Tracker - Backend" cmd /k "cd /d "%PROJECT%backend" && node server.js"
start "Flight Tracker - Frontend" cmd /k "cd /d "%PROJECT%client" && npm run dev"

echo Backend starting on http://localhost:3001
echo Frontend starting on http://localhost:5173
echo.
echo Both servers are launching in separate windows.
timeout /t 3 >nul
start "" "http://localhost:5173"
