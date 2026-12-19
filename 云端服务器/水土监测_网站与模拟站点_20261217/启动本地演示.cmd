@echo off
setlocal
cd /d "%~dp0"
node demo/local-preview.mjs
if errorlevel 1 pause
