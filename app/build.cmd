@echo off
rem Builds the nottee Windows app into app\dist\nottee.exe.
rem Needs the .NET 10 SDK. Packages are downloaded once from nuget.org into
rem app\.packages (about 1.2 GB), inside this folder and not on drive C.
setlocal
cd /d "%~dp0"
where dotnet >nul 2>nul
if errorlevel 1 (
  echo The .NET SDK was not found. Install the .NET 10 SDK from https://dotnet.microsoft.com/download and run this file again.
  exit /b 1
)
set NUGET_PACKAGES=%~dp0.packages
set NUGET_HTTP_CACHE_PATH=%~dp0.packages\.http-cache
set DOTNET_CLI_TELEMETRY_OPTOUT=1
set DOTNET_NOLOGO=1
tasklist /fi "imagename eq nottee.exe" 2>nul | "%SystemRoot%\System32\find.exe" /i "nottee.exe" >nul
if not errorlevel 1 (
  echo nottee is running. Choose Quit in its tray menu, then run this file again.
  exit /b 1
)
dotnet publish nottee.csproj -c Release -o dist -v minimal
if errorlevel 1 exit /b 1
echo.
echo Built: %~dp0dist\nottee.exe
