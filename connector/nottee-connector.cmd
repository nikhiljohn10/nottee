@echo off
rem Started by the browser, and only by it, for nottee's own extension
rem (native messaging: see chromium.json and firefox.json in this folder).
rem Nothing may be printed here: the browser reads this program's output.
setlocal EnableExtensions DisableDelayedExpansion
rem Node from PATH only: never a file named "node" in the current folder.
set "NODE="
for %%I in (node.exe) do set "NODE=%%~$PATH:I"
rem A browser that was open while Node.js was installed has the old PATH.
if not defined NODE for /f "tokens=2,*" %%A in ('%SystemRoot%\System32\reg.exe query "HKLM\SOFTWARE\Node.js" /v InstallPath /reg:64 2^>nul') do if exist "%%Bnode.exe" set "NODE=%%Bnode.exe"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE exit /b 1
"%NODE%" "%~dp0connector.js" %*
