@echo off
rem nottee pre-flight (v2, Phase 1). Run engine\setup.cmd first.
rem Tests audio capture, Whisper on the GPU and the speaker models on this PC
rem and writes engine\preflight-report.md.
rem Options are passed on, for example:  preflight.cmd --language en
rem All options:                         preflight.cmd --help
setlocal EnableExtensions
cd /d "%~dp0"

rem Where the environment, the downloads and the setup's mark are kept.
rem Normally this folder. When the file "per-user" lies here (an install made
rem with administrator rights puts it there), the program folder is not
rem writable and they go into the user's own profile: the file's first line
rem is the folder below %LOCALAPPDATA%. Each Windows user then has their own.
set "STATE=%~dp0"
if not exist "%~dp0per-user" goto state_known
set "REL="
set /p REL=<"%~dp0per-user"
if not defined REL goto state_known
if not "%REL:..=%"=="%REL%" goto state_known
if not "%REL::=%"=="%REL%" goto state_known
if "%REL:~0,1%"=="\" goto state_known
set "STATE=%LOCALAPPDATA%\%REL%\"
if not exist "%STATE%" mkdir "%STATE%"
:state_known
set "NOTTEE_ENGINE_STATE=%STATE%"

if exist "%STATE%.venv\Scripts\python.exe" goto run
echo STOPPED: %STATE%.venv was not found. Run engine\setup.cmd first.
echo.
pause
exit /b 1

:run
"%STATE%.venv\Scripts\python.exe" preflight.py %*
set "RESULT=%ERRORLEVEL%"
echo.
pause
exit /b %RESULT%
