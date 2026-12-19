@echo off
setlocal
pushd "%~dp0"
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 goto fail
set "TF=..\..\..\F407_TF_Validation"
set "work=%TEMP%\a3cam-%RANDOM%-%RANDOM%"
mkdir "%work%" || goto fail
cl /nologo /std:c11 /O2 /W3 /WX /TC /I. /I..\Inc /I..\..\Station\Tests /I%TF%\Core\Inc /I%TF%\Middlewares\FatFs /Fo"%work%\\" /Fe"%work%\camera.exe" camera.c ..\..\..\F407_Camera_J2_Validation\Src\jpeg_find.c %TF%\Core\Src\tf_logic.c %TF%\Middlewares\FatFs\ff.c /link /INCREMENTAL:NO
if errorlevel 1 goto fail
"%work%\camera.exe"
if errorlevel 1 goto fail
popd
exit /b 0
:fail
popd
exit /b 1
