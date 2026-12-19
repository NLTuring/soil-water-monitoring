@echo off
setlocal
pushd "%~dp0" || exit /b 1
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 goto fail
set "TF=..\..\..\F407_TF_Validation"
set "FF=%TF%\Middlewares\FatFs"
set "A1=..\..\Station"
set "J2=..\..\..\F407_Camera_J2_Validation"
set "work=%TEMP%\a3transfer-%RANDOM%-%RANDOM%"
mkdir "%work%" || goto fail
cl /nologo /std:c11 /O2 /Gy /TC /W3 /WX /I. /I..\Inc /I..\..\StationA2\Inc /I%A1%\Inc /I%A1%\Tests /I%TF%\Core\Inc /I%FF% /Fo"%work%\\" /Fe"%work%\transfer.exe" transfer.c ..\Src\a3_transfer.c ..\Src\a3_app.c ..\Src\a3_state.c %J2%\Src\jpeg_find.c %TF%\Core\Src\tf_logic.c %FF%\ff.c /link /INCREMENTAL:NO /OPT:REF
if errorlevel 1 goto fail
"%work%\transfer.exe"
if errorlevel 1 goto fail
popd
exit /b 0
:fail
popd
exit /b 1
