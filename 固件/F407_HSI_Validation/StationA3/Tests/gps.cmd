@echo off
setlocal
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 exit /b 1
pushd "%~dp0"
set "OUT=%TEMP%\A3GPS-%RANDOM%-%RANDOM%"
mkdir "%OUT%" || goto fail
cl /nologo /std:c11 /W4 /WX /TC /FIhal_host_stub.h /I..\..\Tests\Cloud_R8_host /I..\Inc /I..\..\Core\Inc ..\Src\a3_gps_air.c ..\Src\a3_gps.c gps.c /Fo"%OUT%\\" /Fe"%OUT%\gps.exe" /link /INCREMENTAL:NO
if errorlevel 1 goto fail
node gps.mjs "%OUT%\gps.exe"
if errorlevel 1 goto fail
popd
exit /b 0
:fail
popd
exit /b 1
