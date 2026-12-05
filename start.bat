@echo off
rem Starts the FastAPI backend and the Vite frontend in separate windows.
rem Port 8000 is used by another app on this machine, so the backend defaults to 8010.
setlocal
cd /d "%~dp0"

if not defined BACKEND_PORT set BACKEND_PORT=8010
set FRONTEND_PORT=5175

if not exist "Scripts\python.exe" (
    echo Python venv not found in %CD%\Scripts. Create it with: uv venv
    pause
    exit /b 1
)

if not exist "frontend\node_modules" (
    echo Installing frontend dependencies...
    pushd frontend
    call npm install || (popd & pause & exit /b 1)
    popd
)

start "Backend :%BACKEND_PORT%" cmd /k "cd /d "%~dp0backend" && ..\Scripts\python.exe -m uvicorn main:app --port %BACKEND_PORT% --reload"
start "Frontend :%FRONTEND_PORT%" cmd /k "cd /d "%~dp0frontend" && npm run dev -- --port %FRONTEND_PORT% --strictPort"

rem Give both servers a moment, then open the app.
timeout /t 5 /nobreak >nul
start "" http://localhost:%FRONTEND_PORT%

endlocal
