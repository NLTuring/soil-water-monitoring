@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Local loopback lab - ws_dev_demo
node tools/start-lab.mjs
pause
