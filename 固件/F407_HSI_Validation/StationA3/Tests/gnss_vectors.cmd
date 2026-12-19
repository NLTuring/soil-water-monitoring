@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || exit /b 1
set "NODE_OPTIONS="
set "NODE_COMPILE_CACHE="
set "CL="
set "_CL_="
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if not "%errorlevel%"=="0" exit /b 1
if not defined TEMP exit /b 1
set "work=%TEMP%\a3-gnss-%RANDOM%-%RANDOM%"
mkdir "%work%" || exit /b 1
set "result=1"
node --permission --allow-fs-read=* gnss_vectors.mjs --c-input > "%work%\vectors.txt"
if not "%errorlevel%"=="0" goto finish
cl.exe /nologo /O2 /std:c11 /WX /W3 /TC /DA3_BRIDGE_LAB /DA3_FIXTURE /FIhal_host_stub.h ^
 /I..\R2 /I..\Inc /I..\Vendor /I..\..\StationA2\Inc /I..\..\Tests\Cloud_R8_host /I..\..\Core\Inc ^
 /Fo"%work%\\" /Fe"%work%\gnss_vectors.exe" gnss_vectors.c ..\Src\a3_codec.c ..\Vendor\monocypher.c ..\..\Core\Src\gnss_g2.c /link /INCREMENTAL:NO
if not "%errorlevel%"=="0" goto finish
"%work%\gnss_vectors.exe" < "%work%\vectors.txt"
if not "%errorlevel%"=="0" goto finish
set "result=0"
:finish
del /q "%work%\*.obj" "%work%\vectors.txt" "%work%\gnss_vectors.exe" 2>nul
rmdir "%work%" || set "result=1"
popd
exit /b %result%
