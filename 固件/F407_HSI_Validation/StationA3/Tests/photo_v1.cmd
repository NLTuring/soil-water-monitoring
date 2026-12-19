@echo off
setlocal
pushd "%~dp0" || exit /b 1
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if not "%errorlevel%"=="0" goto fail
set "TF=..\..\..\F407_TF_Validation\Core"
set "work=%TEMP%\a3photo-%RANDOM%-%RANDOM%"
mkdir "%work%" || goto fail
cl /nologo /std:c11 /O2 /TC /W4 /WX /I..\R2 /I..\Inc /I%TF%\Inc /Fo"%work%\\" /Fe"%work%\photo_v1.exe" photo_v1.c %TF%\Src\tf_logic.c /link /INCREMENTAL:NO
if not "%errorlevel%"=="0" goto fail
"%work%\photo_v1.exe"
if not "%errorlevel%"=="0" goto fail
del /q "%work%\photo_v1.exe" "%work%\photo_v1.obj" "%work%\tf_logic.obj"
rmdir "%work%"
popd
exit /b 0
:fail
popd
exit /b 1
