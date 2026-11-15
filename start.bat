@echo off
title BJBETA Video Extractor
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies, first run only...
  call npm install --no-fund --no-audit
)
start "" http://localhost:8787
node server.mjs
pause
