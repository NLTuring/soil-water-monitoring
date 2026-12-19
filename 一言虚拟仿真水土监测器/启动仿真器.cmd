@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Yiyan Virtual Soil Monitor - local lab
node src/server.js %*
pause
