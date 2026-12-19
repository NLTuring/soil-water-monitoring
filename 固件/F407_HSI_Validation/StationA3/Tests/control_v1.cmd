@echo off
setlocal
pushd "%~dp0" || exit /b 1
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if not "%errorlevel%"=="0" goto fail
set "TF=..\..\..\F407_TF_Validation"
set "J2=..\..\..\F407_Camera_J2_Validation"
set "work=%TEMP%\a3control-%RANDOM%-%RANDOM%"
mkdir "%work%" || goto fail
cl /nologo /O2 /std:c11 /WX /TC /DA3_BRIDGE_LAB /DA3_FIXTURE /I..\R2 /I..\Inc /I..\..\StationA2\Inc /I..\..\Station\Inc /Fo"%work%\\" /W3 /I. /I..\Vendor /I..\..\Station\Tests /I%TF%\Core\Inc /I%TF%\Middlewares\FatFs control_host.c ..\R2\control_v1.c ..\R2\store_v1.c ..\Src\a3_codec.c ..\Vendor\monocypher.c %J2%\Src\jpeg_find.c %TF%\Core\Src\tf_logic.c %TF%\Middlewares\FatFs\ff.c /Fe"%work%\control.exe" /link /INCREMENTAL:NO
if not "%errorlevel%"=="0" goto fail
node control_v1.mjs "%work%\control.exe"
if not "%errorlevel%"=="0" goto fail
popd
exit /b 0
:fail
popd
exit /b 1
