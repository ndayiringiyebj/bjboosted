@echo off
title BJBETA Cloudflare Worker
cd /d "%~dp0worker"
if not exist node_modules (
  echo Installing Worker dependencies, first run only...
  call npm install --no-fund --no-audit
)
start "" http://localhost:8788
call npm run dev
pause
