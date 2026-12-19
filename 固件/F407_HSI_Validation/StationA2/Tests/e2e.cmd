@echo off
setlocal
pushd "%~dp0"
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 goto fail
set "TF=..\..\..\F407_TF_Validation"
set "FF=%TF%\Middlewares\FatFs"
set "A1=..\..\Station"
set "work=%TEMP%\a2e2e-%RANDOM%-%RANDOM%"
mkdir "%work%" || goto fail
cl /nologo /std:c11 /O2 /TC /W3 /WX /DSTATION_TIME_TEST /I..\Inc /I%A1%\Inc /I%A1%\Tests /I%A1%\Tests\probe /I%TF%\Core\Inc /I%FF% /Fo"%work%\\" /Fe"%work%\e2e.exe" e2e.c ..\Src\station.c %A1%\Src\station_probe.c %A1%\Src\station_time.c ..\Src\station_log.c ..\Src\a2_store.c ..\Src\a2_upload.c ..\Src\a2_wire.c %TF%\Core\Src\tf_logic.c %FF%\ff.c /link /INCREMENTAL:NO
if errorlevel 1 goto fail
"%work%\e2e.exe"
if errorlevel 1 goto fail
for %%f in (e2e station station_probe station_time station_log a2_store a2_upload a2_wire tf_logic ff) do del /q "%work%\%%f.obj"
del /q "%work%\e2e.exe"
rmdir "%work%"
popd
exit /b 0
:fail
echo A2 offline end-to-end check failed.
popd
exit /b 1
