@echo off
setlocal
cd /d "%~dp0"

if not exist "node_modules" (
    echo Installing npm packages...
    call npm install
)

echo Starting Next.js UK Schools Outreach on http://127.0.0.1:3000 ...
start "" cmd /c "timeout /t 3 /nobreak >nul & start http://127.0.0.1:3000"
call npm run dev
endlocal
