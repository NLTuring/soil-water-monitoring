@echo off
setlocal EnableExtensions DisableDelayedExpansion
rem Host only. Both readers and all disk I/O use the process RAM image.
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if not "%errorlevel%"=="0" exit /b 1
set "CL="
set "_CL_="
set "LINK="
set "_LINK_="
python -B "%~dp0store_build.py"
exit /b %errorlevel%
