@echo off
setlocal
pushd "%~dp0"
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 goto fail
set "TF=..\..\..\F407_TF_Validation"
set "FF=%TF%\Middlewares\FatFs"
if not exist log_build mkdir log_build
cl /nologo /std:c11 /O2 /TC /W3 /I..\Inc /I%TF%\Core\Inc /I%FF% /Folog_build\ /Felog_build\log_host.exe log_host.c ..\Src\station_log.c %TF%\Core\Src\tf_logic.c %FF%\ff.c /link /INCREMENTAL:NO
if errorlevel 1 goto fail
log_build\log_host.exe
if not "%errorlevel%"=="0" goto fail
popd
exit /b 0
:fail
popd
exit /b 1
