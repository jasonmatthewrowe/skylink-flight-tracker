@echo off
rem Sector observatory collector, detached from any shell.
rem
rem Two things this must do that a bare `node server.js` did not:
rem   1. Log. The first run died after 43 minutes and left no evidence at all,
rem      because its output went to a console window that is now gone.
rem   2. Come back. A single exit should not cost hours of collection.
rem
rem Close this window to stop collecting for good.
title SkyLink Collector - SWIM observatory
cd /d "%~dp0backend"
:loop
echo ============ collector starting %DATE% %TIME% ============>>collector.log
node server.js >>collector.log 2>&1
echo ============ collector EXITED  %DATE% %TIME% (code %ERRORLEVEL%) ============>>collector.log
echo Collector exited at %TIME% - restarting in 15s. Close this window to stop.
timeout /t 15 /nobreak >nul
goto loop
