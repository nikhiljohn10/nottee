@echo off
rem nottee engine setup: everything recording needs.
rem Creates a Python 3.11 environment in engine\.venv, installs the pinned
rem packages from requirements.txt and requirements-gpu.txt into it, and
rem downloads the Whisper and speaker models into data\models after showing
rem their size and asking.
rem Nothing is installed outside the nottee folder (or, in an install made
rem for all users, the user's own folder: see below). Run it again at any time:
rem it reuses the environment and only fetches what is missing.
rem
rem While it is under way the file engine\setup.unfinished exists. It is
rem removed once the packages are installed and load. nottee does not start
rem the engine while that file is there, and offers to continue the setup:
rem a setup that was paused or cut off (window closed, power cut, no
rem network) can leave an environment with only half of its packages.
rem Continuing loses nothing: fetch_wheels.py downloads the packages into
rem engine\.wheels and carries on in the middle of a file. If that way of
rem downloading fails, pip downloads in its own way, which starts a file
rem that was cut off again from zero.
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
rem A connection that drops is tried again before a package counts as failed.
set "PIPNET=--retries 8 --timeout 30"

echo.
echo === nottee engine setup ===
echo.

rem Where the environment, the downloads and the setup's mark are kept.
rem Normally this folder. When the file "per-user" lies here (an install made
rem with administrator rights puts it there), the program folder is not
rem writable and they go into the user's own profile: the file's first line
rem is the folder below %LOCALAPPDATA%. Each Windows user then has their own.
rem The edition from the Microsoft Store names the folder (app\Store.cs).
set "STATE=%~dp0"
if not defined NOTTEE_ENGINE_HOME goto state_here
set "STATE=%NOTTEE_ENGINE_HOME%\"
if not exist "%STATE%" mkdir "%STATE%"
goto state_known
:state_here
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

> "%STATE%setup.unfinished" echo The setup of the nottee engine was started and has not finished.
if not exist "%STATE%setup.unfinished" echo NOTE: the folder %STATE% cannot be written to. The steps below will say more.

rem --- 1. Python 3.11, 64-bit -------------------------------------------
set "PYCHECK=import sys; sys.exit(0 if sys.version_info[:2]==(3,11) and sys.maxsize==2**63-1 else 1)"
set "PY="
rem The edition from the Store brings Python. It is copied out of the program
rem folder first: an environment keeps the path of the Python it was made
rem from, and that folder gets a new name with every update.
if not defined NOTTEE_ENGINE_HOME goto find_python
if not exist "%~dp0..\python\python.exe" goto find_python
if exist "%STATE%python\python.exe" goto own_python
if exist "%STATE%python.part" rmdir /s /q "%STATE%python.part"
xcopy "%~dp0..\python" "%STATE%python.part\" /e /i /q /y >nul
if errorlevel 1 goto find_python
ren "%STATE%python.part" python
:own_python
"%STATE%python\python.exe" -c "%PYCHECK%" >nul 2>nul
if not errorlevel 1 set PY="%STATE%python\python.exe"
if defined PY goto have_python
:find_python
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
rem Without one Whisper runs on the processor: slower, but it works. NVIDIA's
rem packages (1.3 GB) are then left out, and the file "no-nvidia" says so to
rem nottee, which would miss them otherwise. A card that is added later gets
rem them with "Repair engine".
set "GPUREQ=requirements-gpu.txt"
if exist "%STATE%no-nvidia" del /q "%STATE%no-nvidia"
%PY% preflight.py --check-driver
if errorlevel 3 goto no_nvidia
if errorlevel 1 goto fail
echo [2/6] NVIDIA driver found.
goto nvidia_known
:no_nvidia
set "GPUREQ="
> "%STATE%no-nvidia" echo No NVIDIA driver answered when the engine was set up.
echo [2/6] No NVIDIA graphics card: transcripts are written by the processor, which is slower.
:nvidia_known

rem --- 3. Virtual environment -------------------------------------------
if exist "%STATE%.venv\Scripts\python.exe" goto check_venv
echo [3/6] Creating the environment in %STATE%.venv ...
%PY% -m venv "%STATE%.venv"
if errorlevel 1 goto venv_failed
if not exist "%STATE%.venv\Scripts\python.exe" goto venv_failed
goto have_venv

:check_venv
rem An environment whose creation was cut off has a python.exe but no pip.
"%STATE%.venv\Scripts\python.exe" -c "%PYCHECK%" >nul 2>nul
if errorlevel 1 goto broken_venv
"%STATE%.venv\Scripts\python.exe" -m pip --version >nul 2>nul
if errorlevel 1 goto broken_venv
goto have_venv

:broken_venv
if defined AUTO goto rebuild_venv
echo STOPPED: %STATE%.venv exists but is not a working Python 3.11 environment.
echo Delete that folder and run this file again.
goto fail

:rebuild_venv
echo [3/6] The environment in %STATE%.venv is incomplete. Making it again ...
rmdir /s /q "%STATE%.venv"
if exist "%STATE%.venv" goto venv_locked
%PY% -m venv "%STATE%.venv"
if errorlevel 1 goto venv_failed
if not exist "%STATE%.venv\Scripts\python.exe" goto venv_failed
goto have_venv

:venv_locked
echo STOPPED: the incomplete environment in %STATE%.venv could not be removed.
echo A program still uses a file in it. Quit nottee, start it again and
echo continue the setup.
goto fail

:venv_failed
echo STOPPED: the environment could not be created in %STATE%.venv.
echo Read the message above. A common cause is an antivirus program blocking
echo new files in this folder.
goto fail

:have_venv
echo [3/6] Environment ready: %STATE%.venv

rem --- 4. Packages ------------------------------------------------------
echo.
echo [4/6] About to download and install the pinned packages:
echo         requirements.txt       about 150 MB  (Whisper, speaker models, audio)
if defined GPUREQ echo         requirements-gpu.txt   about 1.3 GB  (NVIDIA CUDA 12 and cuDNN 9 runtime)
if defined GPUREQ echo       They need about 3 GB of disk space in %STATE%.venv.
if not defined GPUREQ echo       They need about 1 GB of disk space in %STATE%.venv.
echo       No models are downloaded by this step.
echo.
if defined AUTO goto install_packages
echo       Press a key to start, or close this window to cancel.
pause >nul

:install_packages
rem Download first, in a way that can be continued, then install from the
rem folder without the network.
"%STATE%.venv\Scripts\python.exe" fetch_wheels.py "%STATE%.wheels" requirements-tools.txt requirements.txt %GPUREQ%
if errorlevel 1 goto pip_online
echo       Installing the packages ...
rem First pip and setuptools themselves: the ones Python 3.11 brings are old.
"%STATE%.venv\Scripts\python.exe" -m pip install --disable-pip-version-check %PIPQUIET% --no-index --no-cache-dir --find-links "%STATE%.wheels" --only-binary=:all: --require-hashes -r requirements-tools.txt
if errorlevel 1 goto pip_online
"%STATE%.venv\Scripts\python.exe" -m pip install --disable-pip-version-check %PIPQUIET% --no-index --no-cache-dir --find-links "%STATE%.wheels" --only-binary=:all: --require-hashes -r requirements.txt
if errorlevel 1 goto pip_online
if defined GPUREQ "%STATE%.venv\Scripts\python.exe" -m pip install --disable-pip-version-check %PIPQUIET% --no-index --no-cache-dir --find-links "%STATE%.wheels" --only-binary=:all: --require-hashes -r requirements-gpu.txt
if errorlevel 1 goto pip_online
goto pip_check

:pip_online
echo.
echo       That did not work. Letting pip download in its own way ...
"%STATE%.venv\Scripts\python.exe" -m pip install --disable-pip-version-check %PIPQUIET% %PIPNET% --only-binary=:all: --require-hashes -r requirements-tools.txt
if errorlevel 1 goto pip_failed
"%STATE%.venv\Scripts\python.exe" -m pip install --disable-pip-version-check %PIPQUIET% %PIPNET% --only-binary=:all: --require-hashes -r requirements.txt
if errorlevel 1 goto pip_failed
if defined GPUREQ "%STATE%.venv\Scripts\python.exe" -m pip install --disable-pip-version-check %PIPQUIET% %PIPNET% --only-binary=:all: --require-hashes -r requirements-gpu.txt
if errorlevel 1 goto pip_failed

:pip_check
"%STATE%.venv\Scripts\python.exe" -m pip check
if errorlevel 1 goto pip_failed

rem --- 5. Check that everything can be imported -------------------------
echo.
echo [5/6] Checking the installation ...
"%STATE%.venv\Scripts\python.exe" preflight.py --check-install
if errorlevel 1 goto install_broken
rem The packages are in and load: from here on the engine can be started.
del /q "%STATE%setup.unfinished" >nul 2>nul
rem The downloaded files are installed now and no longer needed.
if exist "%STATE%.wheels" rmdir /s /q "%STATE%.wheels"

rem --- 6. Models ----------------------------------------------------------
echo.
echo [6/6] Models (Whisper medium and the speaker models) ...
if "%MODELS%"=="no" goto models_skipped
if "%MODELS%"=="yes" goto models_agreed
"%STATE%.venv\Scripts\python.exe" preflight.py --download-models
if errorlevel 1 goto models_failed
goto models_done
:models_agreed
"%STATE%.venv\Scripts\python.exe" preflight.py --download-models --yes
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
echo The packages are installed, so nottee can record; transcription needs the
echo models. Check the internet connection and the free disk space, then start
echo the setup again. It continues where it stopped.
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
