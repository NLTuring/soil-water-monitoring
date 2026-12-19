@echo off
chcp 65001 >nul
title Stop simulator and site tunnel
for /f "tokens=5" %%a in ('netstat -aon ^| findstr "LISTENING" ^| findstr ":8791 :15381"') do taskkill /PID %%a /F
pause
