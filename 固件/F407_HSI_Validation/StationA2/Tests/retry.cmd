@echo off
setlocal
pushd "%~dp0"
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 goto fail
set "work=%TEMP%\a2retry-%RANDOM%-%RANDOM%"
mkdir "%work%" || goto fail
cl /nologo /std:c11 /W4 /WX /TC /I..\Inc /I..\..\Station\Inc /Fo"%work%\\" /Fe"%work%\retry.exe" retry.c ..\Src\a2_upload.c ..\Src\a2_wire.c /link /INCREMENTAL:NO
if errorlevel 1 goto fail
"%work%\retry.exe"
if not "%errorlevel%"=="0" goto fail
popd
exit /b 0
:fail
popd
exit /b 1
