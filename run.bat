@echo off
cd /d "%~dp0"

echo Starting World Monitor dev server...
start "World Monitor Dev Server" cmd /k "npm run dev"

echo Waiting for server to boot...
timeout /t 6 /nobreak >nul

echo Opening http://localhost:3000 in your browser...
start "" "http://localhost:3000"
