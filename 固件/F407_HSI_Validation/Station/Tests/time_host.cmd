@echo off
setlocal
pushd "%~dp0"
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 goto fail
if not exist time_build mkdir time_build
cl /nologo /std:c11 /O2 /TC /W4 /WX /DSTATION_TIME_TEST /I..\Inc /I. /Fotime_build\ /Fetime_build\time_test.exe time_test.c ..\Src\station_time.c /link /INCREMENTAL:NO
if errorlevel 1 goto fail
time_build\time_test.exe
if not "%errorlevel%"=="0" goto fail
popd
exit /b 0
:fail
popd
exit /b 1
