@echo off
setlocal
pushd "%~dp0"
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 goto fail
set "work=%TEMP%\a3power-%RANDOM%-%RANDOM%"
mkdir "%work%" || goto fail
cl /nologo /std:c11 /O2 /W4 /WX /TC /I. /I..\Inc /Fo"%work%\\" /Fe"%work%\power.exe" power.c /link /INCREMENTAL:NO
if errorlevel 1 goto fail
"%work%\power.exe"
if errorlevel 1 goto fail
popd
exit /b 0
:fail
popd
exit /b 1
