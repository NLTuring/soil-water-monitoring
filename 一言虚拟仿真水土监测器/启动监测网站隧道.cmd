@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Monitoring site tunnel - auto reconnect
node tools/tunnel.mjs
pause
