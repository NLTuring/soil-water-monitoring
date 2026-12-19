@echo off
setlocal
pushd "%~dp0" || exit /b 1
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 exit /b 1
set "TF=..\..\..\F407_TF_Validation\Core"
set "work=%TEMP%\a3-v1182-%RANDOM%-%RANDOM%"
mkdir "%work%" || exit /b 1
cl /nologo /std:c11 /O2 /TC /W4 /WX /UNDEBUG /I..\R2 /I..\Inc /I%TF%\Inc /Fo"%work%\\" /Fe"%work%\v1182_device.exe" v1182_device.c ..\R2\photo_v1.c %TF%\Src\tf_logic.c /link /INCREMENTAL:NO 1>&2
if not errorlevel 1 "%work%\v1182_device.exe"
set "result=%errorlevel%"
del /q "%work%\*.obj" "%work%\v1182_device.exe" 2>nul
rmdir "%work%" || exit /b 1
popd
exit /b %result%
