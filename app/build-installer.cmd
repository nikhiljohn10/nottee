@echo off
rem Builds the nottee installer: app\installer\out\nottee-setup-<version>.exe.
rem It first builds the Windows app (build.cmd), then packs it with the hub,
rem the extensions and the engine's source. The installer brings no Node.js:
rem its page "Programs nottee needs" is made from dependencies.json (by
rem scripts\make-installer-deps.js) and installs or updates the PC's own.
rem Needs Inno Setup 6 (https://jrsoftware.org/isinfo.php), looked for in
rem app\.tools\innosetup, on PATH and in the usual install folders.
rem   build-installer.cmd         the real installer
rem   build-installer.cmd test    a copy named "nottee test" with its own id,
rem                               for trying an install next to a real one
setlocal EnableExtensions
cd /d "%~dp0"

set "ISCC=%~dp0.tools\innosetup\ISCC.exe"
if not exist "%ISCC%" for %%I in (ISCC.exe) do set "ISCC=%%~$PATH:I"
if not exist "%ISCC%" set "ISCC=%LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe"
if not exist "%ISCC%" set "ISCC=%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe"
if not exist "%ISCC%" (
  echo Inno Setup 6 was not found. Install it from https://jrsoftware.org/isinfo.php
  echo or with:  winget install --id JRSoftware.InnoSetup -e
  exit /b 1
)

set "NODE="
for %%I in (node.exe) do set "NODE=%%~$PATH:I"
if not defined NODE (
  echo Node.js was not found on PATH. The build scripts need it.
  exit /b 1
)
"%NODE%" -e "process.exit(Number(process.versions.node.split('.')[0])>=20?0:1)"
if errorlevel 1 (
  echo The Node.js on PATH is older than version 20. Install Node.js 20 or newer.
  exit /b 1
)
for /f "delims=" %%V in ('node -p "require('../package.json').version"') do set "VERSION=%%V"
if not defined VERSION (
  echo Could not read the version from package.json.
  exit /b 1
)

"%NODE%" "%~dp0..\scripts\make-installer-deps.js"
if errorlevel 1 exit /b 1
rem The installer packs extension\chromium and extension\firefox: build them from extension\src first.
"%NODE%" "%~dp0..\scripts\build-extension.js"
if errorlevel 1 exit /b 1

call "%~dp0build.cmd"
if errorlevel 1 exit /b 1

rem Each build gets its own number (Settings, Engine and updates shows it).
set "BUILD="
for /f "delims=" %%B in ('node "%~dp0..\scripts\build-number.js" "%~dp0dist"') do set "BUILD=%%B"
if not defined BUILD (
  echo Could not make the build number.
  exit /b 1
)

set "EXTRA="
if /i "%~1"=="test" set "EXTRA=/DTestBuild"
"%ISCC%" /Qp %EXTRA% "/DAppVersion=%VERSION%" "/DAppBuild=%BUILD%" "%~dp0installer\nottee.iss"
if errorlevel 1 exit /b 1
echo.
echo Built: %~dp0installer\out (version %VERSION%, build %BUILD%)
