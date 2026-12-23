@echo off
rem SWIM keepalive - connects briefly so FAA does not disable the subscription
rem for 60-day inactivity (it disables after 60 days, deletes ~30 days later).
rem Appends one line per run to backend\keepalive.log.
cd /d "%~dp0backend"
node keepalive.js >>keepalive.log 2>&1
