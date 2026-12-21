@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0local\windows\console.ps1" -Start %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
    echo.
    echo Paper Radar failed to start. Check the message above.
    pause
)
exit /b %EXIT_CODE%
