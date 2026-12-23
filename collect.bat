@echo off
rem Sector observatory collector - runs the backend detached from any shell.
rem Writes to backend\data\observatory.db (WAL, survives restarts).
rem Close this window to stop collecting.
title SkyLink Collector - SWIM observatory
cd /d "%~dp0backend"
node server.js
