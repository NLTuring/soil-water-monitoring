@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Yiyan Virtual Soil Monitor - production site
node src/server.js --profile production %*
pause
