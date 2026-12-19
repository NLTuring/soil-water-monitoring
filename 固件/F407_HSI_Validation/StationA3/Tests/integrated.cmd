@echo off
setlocal
pushd "%~dp0"
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if not "%errorlevel%"=="0" goto fail
set "TF=..\..\..\F407_TF_Validation"
set "FF=%TF%\Middlewares\FatFs"
set "A1=..\..\Station"
set "A2=..\..\StationA2"
set "J2=..\..\..\F407_Camera_J2_Validation"
set "work=%TEMP%\a3full-%RANDOM%-%RANDOM%"
mkdir "%work%" || goto fail
cl /nologo /std:c11 /O2 /TC /W3 /WX /DSTATION_TIME_TEST /DA3_CAM_HOST /DA3_POWER_HOST /DA3_FIXTURE /I. /I..\Inc /I..\Vendor /I%A2%\Inc /I%A1%\Inc /I%A1%\Tests /I%A1%\Tests\probe /I%TF%\Core\Inc /I%FF% /Fo"%work%\\" /Fe"%work%\integrated.exe" integrated.c ..\Src\station.c %A1%\Src\station_probe.c %A1%\Src\station_time.c ..\Src\station_log.c %A2%\Src\a2_store.c ..\Src\a2_upload.c %A2%\Src\a2_wire.c ..\Src\a3_app.c ..\Src\a3_link.c ..\Src\a3_state.c ..\Src\a3_codec.c ..\Vendor\monocypher.c ..\Src\a3_camera.c %J2%\Src\jpeg_find.c ..\Src\a3_power.c %TF%\Core\Src\tf_logic.c %FF%\ff.c /link /INCREMENTAL:NO
if not "%errorlevel%"=="0" goto fail
python -I -B -X utf8 fixture_audit.py "%work%\integrated.exe"
if not "%errorlevel%"=="0" goto fail
popd
exit /b 0
:fail
popd
exit /b 1
