@echo off
setlocal
cd /d "%~dp0"
set "NAVIGATION_DEMO=true"
set "NAVIGATION_TRUST_KEYCLOAK_PROXY=false"
set "NODE_ENV=development"
set "HOST=127.0.0.1"
set "PORT=8000"
echo AIOps navigation: http://127.0.0.1:8000/navigation
echo Keep this window open while using the navigation page.
call npm.cmd run dev
if errorlevel 1 pause
