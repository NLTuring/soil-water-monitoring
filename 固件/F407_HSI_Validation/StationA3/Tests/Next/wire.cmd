@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "NODE_OPTIONS="
set "NODE_COMPILE_CACHE="
set "CL="
set "_CL_="
set "LINK="
set "_LINK_="
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if not "%errorlevel%"=="0" exit /b 1
pushd "%~dp0" || exit /b 1
set "work=wire-build-%RANDOM%-%RANDOM%"
set "result=1"
mkdir "%work%" || goto done
node --permission --allow-fs-read=* wire.mjs
if not "%errorlevel%"=="0" goto cleanup
python -I -B wire_input.py > "%work%\input.txt"
if not "%errorlevel%"=="0" goto cleanup
cl.exe /nologo /O2 /std:c11 /W3 /WX /TC /DA3_BRIDGE_LAB /DA3_FIXTURE /FIhal_host_stub.h ^
 /I..\..\R2 /I..\..\Inc /I..\..\Vendor /I..\..\..\StationA2\Inc /I..\..\..\Tests\Cloud_R8_host ^
 /Fo"%work%\\" /Fe"%work%\wire.exe" wire.c ..\..\Src\a3_codec.c ..\..\Vendor\monocypher.c ^
 /link /INCREMENTAL:NO /WX > "%work%\build.txt" 2>&1
if not "%errorlevel%"=="0" (
  type "%work%\build.txt"
  goto cleanup
)
echo PASS isolated MSVC host build /W3 /WX A3_BRIDGE_LAB A3_FIXTURE
"%work%\wire.exe" < "%work%\input.txt"
if not "%errorlevel%"=="0" goto cleanup
set "result=0"
:cleanup
del /q "%work%\input.txt" "%work%\build.txt" "%work%\wire.obj" "%work%\a3_codec.obj" "%work%\monocypher.obj" "%work%\wire.exe" 2>nul
rmdir "%work%" || set "result=1"
:done
popd
exit /b %result%
