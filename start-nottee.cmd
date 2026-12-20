@echo off
rem Starts the nottee hub and opens the web GUI. Keep this window open during meetings.
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo nottee needs Node.js 20 or newer. Install it from https://nodejs.org and run this file again.
  pause
  exit /b 1
)
node server\index.js --open
if errorlevel 1 pause
