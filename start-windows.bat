@echo off
chcp 65001 >nul
cd /d "%~dp0"
set OPEN_BROWSER=1
echo FusionCompute VRM console starting...
echo The browser should open automatically. If not, open the URL shown below.
echo Do not close this window during the demo. Press Ctrl+C to stop afterwards.
echo.
py -3 server.py
if not %ERRORLEVEL%==9009 goto end
python server.py
if not %ERRORLEVEL%==9009 goto end
python3 server.py
if not %ERRORLEVEL%==9009 goto end
echo.
echo Failed to start: Python 3 may not be installed.
echo Install Python 3 from python.org and tick "Add python.exe to PATH",
echo then double-click this file again.
:end
pause
