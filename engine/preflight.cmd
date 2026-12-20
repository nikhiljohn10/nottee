@echo off
rem nottee pre-flight (v2, Phase 1). Run engine\setup.cmd first.
rem Tests audio capture, Whisper on the GPU and the speaker models on this PC
rem and writes engine\preflight-report.md.
rem Options are passed on, for example:  preflight.cmd --language en
rem All options:                         preflight.cmd --help
setlocal EnableExtensions
cd /d "%~dp0"

if exist ".venv\Scripts\python.exe" goto run
echo STOPPED: engine\.venv was not found. Run engine\setup.cmd first.
echo.
pause
exit /b 1

:run
".venv\Scripts\python.exe" preflight.py %*
set "RESULT=%ERRORLEVEL%"
echo.
pause
exit /b %RESULT%
