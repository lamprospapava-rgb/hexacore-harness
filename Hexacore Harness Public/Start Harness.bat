@echo off
rem Double-click to open Hexacore Harness in its own window (no terminal).
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 goto nonode

rem Start the local server hidden, then open the window.
wscript //nologo "%~dp0harness-server.vbs"
ping -n 4 127.0.0.1 >nul

set "APP=http://127.0.0.1:4317"
reg query "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe" >nul 2>nul && start "" msedge --app=%APP% && exit /b 0
reg query "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe" >nul 2>nul && start "" chrome --app=%APP% && exit /b 0
start "" %APP%
exit /b 0

:nonode
echo Node.js was not found. Install version 18 or newer from https://nodejs.org
pause
exit /b 1
