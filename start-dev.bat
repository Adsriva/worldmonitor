@echo off
cd /d "%~dp0"
echo Starting World Monitor dev server...
echo Once ready, open http://localhost:3000 in your browser.
echo.
call npm run dev
pause
