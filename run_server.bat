@echo off
cd /d "%~dp0"
echo Starting AutoKal Web Server on http://0.0.0.0:8765 ...
".venv\Scripts\python.exe" -m uvicorn backend.main:app --host 0.0.0.0 --port 8765
