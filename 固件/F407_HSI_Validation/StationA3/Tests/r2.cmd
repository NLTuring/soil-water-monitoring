@echo off
setlocal
pushd "%~dp0" || exit /b 1
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if not "%errorlevel%"=="0" goto fail
set "TF=..\..\..\F407_TF_Validation"
set "J2=..\..\..\F407_Camera_J2_Validation"
set "work=%TEMP%\a3bridge-%RANDOM%-%RANDOM%"
mkdir "%work%" || goto fail
set "flags=/nologo /O2 /std:c11 /WX /TC /DA3_BRIDGE_LAB /DA3_FIXTURE /I..\R2 /I..\Inc /I..\..\StationA2\Inc /I..\..\Station\Inc /Fo"%work%\\""
cl %flags% /W4 /FIhal_host_stub.h /I..\..\Tests\Cloud_R8_host /I..\..\Core\Inc r2_air.c ..\Src\a2_air.c ..\Src\a3_gps_air.c ..\Src\a3_gps.c /Fe"%work%\air.exe" /link /INCREMENTAL:NO
if not "%errorlevel%"=="0" goto fail
"%work%\air.exe"
if not "%errorlevel%"=="0" goto fail
cl %flags% /W3 /I. /I..\Vendor /I..\..\Station\Tests /I%TF%\Core\Inc /I%TF%\Middlewares\FatFs r2_link.c ..\R2\a3_app.c ..\R2\a3_link.c ..\Src\a3_transfer.c ..\Src\a3_state.c ..\Src\a3_codec.c ..\Vendor\monocypher.c %J2%\Src\jpeg_find.c %TF%\Core\Src\tf_logic.c %TF%\Middlewares\FatFs\ff.c /Fe"%work%\link.exe" /link /INCREMENTAL:NO
if not "%errorlevel%"=="0" goto fail
node r2_link.mjs "%work%\link.exe"
if not "%errorlevel%"=="0" goto fail
call transfer.cmd
if not "%errorlevel%"=="0" goto fail
popd
exit /b 0
:fail
popd
exit /b 1
