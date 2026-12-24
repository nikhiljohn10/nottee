@echo off
rem nottee engine setup: everything recording needs.
rem Creates a Python 3.11 environment in engine\.venv, installs the pinned
rem packages from requirements.txt and requirements-gpu.txt into it, and
rem downloads the Whisper and speaker models into data\models after showing
rem their size and asking.
rem Nothing is installed outside the nottee folder. Run it again at any time:
rem it reuses the environment and only fetches what is missing.
rem
rem   setup.cmd                 asks before each download and waits for a key
rem   setup.cmd auto models     no questions: the nottee window starts it this
rem                             way after the owner agreed to the downloads
rem   setup.cmd auto nomodels   the same, without downloading models
setlocal EnableExtensions
cd /d "%~dp0"
set "AUTO="
set "MODELS=ask"
if /i "%~1"=="auto" set "AUTO=1"
if defined AUTO set "MODELS=no"
if defined AUTO if /i "%~2"=="models" set "MODELS=yes"
set "PIPQUIET="
if defined AUTO set "PIPQUIET=--progress-bar off --no-input"

echo.
echo === nottee engine setup ===
echo.

rem --- 1. Python 3.11, 64-bit -------------------------------------------
set "PYCHECK=import sys; sys.exit(0 if sys.version_info[:2]==(3,11) and sys.maxsize==2**63-1 else 1)"
set "PY="
py -3.11 -c "%PYCHECK%" >nul 2>nul
if not errorlevel 1 set "PY=py -3.11"
if defined PY goto have_python
python -c "%PYCHECK%" >nul 2>nul
if not errorlevel 1 set "PY=python"
if defined PY goto have_python

echo STOPPED: Python 3.11 (64-bit) was not found.
echo.
echo nottee's engine needs exactly Python 3.11. Other versions are not used,
echo even if they are installed.
echo   1. Download the "Windows installer (64-bit)" for Python 3.11.9 from
echo      https://www.python.org/downloads/release/python-3119/
echo   2. In the installer, keep "py launcher" ticked.
echo   3. Run this file again.
goto fail

:have_python
echo [1/6] Python 3.11 found: %PY%

rem --- 2. NVIDIA driver -------------------------------------------------
%PY% preflight.py --check-driver
if errorlevel 1 goto fail
echo [2/6] NVIDIA driver found.

rem --- 3. Virtual environment -------------------------------------------
if exist ".venv\Scripts\python.exe" goto check_venv
echo [3/6] Creating the environment in engine\.venv ...
%PY% -m venv .venv
if errorlevel 1 goto venv_failed
if not exist ".venv\Scripts\python.exe" goto venv_failed
goto have_venv

:check_venv
".venv\Scripts\python.exe" -c "%PYCHECK%" >nul 2>nul
if not errorlevel 1 goto have_venv
echo STOPPED: engine\.venv exists but is not a working Python 3.11 environment.
echo Delete the folder engine\.venv and run this file again.
goto fail

:venv_failed
echo STOPPED: the environment could not be created in engine\.venv.
echo Read the message above. A common cause is an antivirus program blocking
echo new files in this folder.
goto fail

:have_venv
echo [3/6] Environment ready: engine\.venv

rem --- 4. Packages ------------------------------------------------------
echo.
echo [4/6] About to download and install the pinned packages:
echo         requirements.txt       about 150 MB  (Whisper, speaker models, audio)
echo         requirements-gpu.txt   about 1.3 GB  (NVIDIA CUDA 12 and cuDNN 9 runtime)
echo       They need about 3 GB of disk space inside engine\.venv.
echo       No models are downloaded by this step.
echo.
if defined AUTO goto install_packages
echo       Press a key to start, or close this window to cancel.
pause >nul

:install_packages
".venv\Scripts\python.exe" -m pip install --disable-pip-version-check %PIPQUIET% --only-binary=:all: -r requirements.txt
if errorlevel 1 goto pip_failed
".venv\Scripts\python.exe" -m pip install --disable-pip-version-check %PIPQUIET% --only-binary=:all: -r requirements-gpu.txt
if errorlevel 1 goto pip_failed
".venv\Scripts\python.exe" -m pip check
if errorlevel 1 goto pip_failed

rem --- 5. Check that everything can be imported -------------------------
echo.
echo [5/6] Checking the installation ...
".venv\Scripts\python.exe" preflight.py --check-install
if errorlevel 1 goto install_broken

rem --- 6. Models ----------------------------------------------------------
echo.
echo [6/6] Models (Whisper medium and the speaker models) ...
if "%MODELS%"=="no" goto models_skipped
if "%MODELS%"=="yes" goto models_agreed
".venv\Scripts\python.exe" preflight.py --download-models
goto models_done
:models_agreed
".venv\Scripts\python.exe" preflight.py --download-models --yes
if errorlevel 1 goto models_failed
goto models_done
:models_skipped
echo       Not downloaded: no models were asked for.
:models_done

echo.
echo Setup finished.
echo   To check this PC first:   run engine\preflight.cmd
echo   To use it:                start nottee. It records the next meeting you join.
echo.
if not defined AUTO pause
exit /b 0

:models_failed
echo.
echo STOPPED: the models could not be downloaded. The message above says why.
echo Check the internet connection and the free disk space, then start the
echo setup again. It continues where it stopped.
goto fail

:pip_failed
echo.
echo STOPPED: a package could not be installed. The message above says which.
echo Check the internet connection and the free disk space, then run this file
echo again. It continues where it stopped.
goto fail

:install_broken
echo.
echo STOPPED: the packages were installed but one of them does not load.
echo The message above says which. If it mentions a missing DLL, install the
echo "Microsoft Visual C++ Redistributable (x64)" from
echo https://aka.ms/vs/17/release/vc_redist.x64.exe and run this file again.
goto fail

:fail
echo.
if not defined AUTO pause
exit /b 1
