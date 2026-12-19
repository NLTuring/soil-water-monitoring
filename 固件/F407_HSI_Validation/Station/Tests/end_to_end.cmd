@echo off
setlocal
pushd "%~dp0"
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 goto fail
set "TF=..\..\..\F407_TF_Validation"
set "FF=%TF%\Middlewares\FatFs"
if not exist end_build mkdir end_build
cl /nologo /std:c11 /O2 /TC /W3 /DSTATION_TIME_TEST /I. /Iprobe /I..\Inc /I%TF%\Core\Inc /I%FF% /Foend_build\ /Feend_build\end_to_end.exe end_to_end.c ..\Src\station.c ..\Src\station_probe.c ..\Src\station_time.c ..\Src\station_log.c %TF%\Core\Src\tf_logic.c %FF%\ff.c /link /INCREMENTAL:NO
if errorlevel 1 goto fail
end_build\end_to_end.exe
if not "%errorlevel%"=="0" goto fail
popd
exit /b 0
:fail
popd
exit /b 1
