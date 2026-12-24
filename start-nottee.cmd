@echo off
rem Starts the nottee hub and opens the web GUI. Keep this window open during meetings.
setlocal
cd /d "%~dp0"
rem Node from PATH only: never a file named "node" that lies in this folder.
set "NODE="
for %%I in (node.exe) do set "NODE=%%~$PATH:I"
if not defined NODE (
  echo nottee needs Node.js 20 or newer. Install it from https://nodejs.org and run this file again.
  pause
  exit /b 1
)
"%NODE%" server\index.js --open
if errorlevel 1 pause
