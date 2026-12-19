@echo off
setlocal
pushd "%~dp0"
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if not "%errorlevel%"=="0" goto fail
set "TF=..\..\..\F407_TF_Validation"
set "FF=%TF%\Middlewares\FatFs"
set "work=%TEMP%\a2store-%RANDOM%-%RANDOM%"
mkdir "%work%" || goto fail
cl /nologo /std:c11 /O2 /W3 /WX /TC /I..\Inc /I..\..\Station\Inc /I..\..\Station\Tests /I%TF%\Core\Inc /I%FF% /Fo"%work%\\" /Fe"%work%\store.exe" store.c ..\Src\a2_store.c ..\Src\station_log.c %TF%\Core\Src\tf_logic.c %FF%\ff.c /link /INCREMENTAL:NO
if not "%errorlevel%"=="0" goto fail
"%work%\store.exe"
if not "%errorlevel%"=="0" goto fail
popd
exit /b 0
:fail
popd
exit /b 1
