@echo off
setlocal
call "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 exit /b 1
pushd "%~dp0"
set "OUT=%TEMP%\A2Air-%RANDOM%-%RANDOM%"
mkdir "%OUT%" || exit /b 1
cl /nologo /std:c11 /W4 /WX /TC /FIhal_host_stub.h /I..\..\Tests\Cloud_R8_host /I..\Inc /I..\..\Core\Inc ..\Src\a2_air.c ..\..\Core\Src\air780_mqtt.c air_check.c /Fo"%OUT%\\" /Fe"%OUT%\air_check.exe" /link /INCREMENTAL:NO
if errorlevel 1 exit /b 1
"%OUT%\air_check.exe"
set "RC=%ERRORLEVEL%"
popd
exit /b %RC%
