@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
    echo [ERROR] Virtual environment not found at .venv\Scripts\python.exe
    echo Run: python -m venv .venv ^&^& .\.venv\Scripts\pip install -r requirements.txt
    pause
    exit /b 1
)

echo Starting UK Schools Outreach Dashboard on http://127.0.0.1:8000 ...
echo Press Ctrl+C in this window to stop the server.
echo.

call ".venv\Scripts\activate.bat"

REM Open browser after short delay so Uvicorn is ready
start "" cmd /c "timeout /t 2 /nobreak >nul & start http://127.0.0.1:8000"

".venv\Scripts\python.exe" -m uvicorn app:app --host 127.0.0.1 --port 8000

endlocal
