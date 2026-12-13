@echo off
rem Double-click to build the extension. Needs Node.js (https://nodejs.org).
cd /d "%~dp0"
node build.js %*
echo.
pause
