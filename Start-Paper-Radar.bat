@echo off
setlocal
set "PS_SCRIPT=%~dp0local\windows\console.ps1"
if exist "%~dp0.venv\Scripts\pythonw.exe" (
    start "" powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "%PS_SCRIPT%" -Start -Hidden %*
    exit /b 0
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%PS_SCRIPT%" -Start %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
    echo.
    echo Paper Radar failed to start. Check the message above.
    pause
)
exit /b %EXIT_CODE%
