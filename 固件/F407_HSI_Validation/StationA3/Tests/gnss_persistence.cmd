@echo off
setlocal EnableExtensions DisableDelayedExpansion
rem Host C only. No application runners, transports, secrets or firmware outputs.
set "src=%~dp0"
set "tf=%~dp0..\..\..\F407_TF_Validation"
set "work=%TEMP%\a3-gnss-persistence-%RANDOM%-%RANDOM%"
mkdir "%work%" || exit /b 1
pushd "%work%" || exit /b 1
set "result=1"
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if not "%errorlevel%"=="0" goto finish
cl /nologo /O2 /std:c11 /W3 /WX /UNDEBUG /TC /DA3_FIXTURE /DA3_BRIDGE_LAB ^
  /I"%src%..\R2" /I"%src%..\Inc" /I"%src%..\Vendor" /I"%src%..\..\StationA2\Inc" ^
  /I"%src%..\..\Station\Inc" /I"%src%..\..\Station\Tests" /I"%tf%\Core\Inc" /I"%tf%\Middlewares\FatFs" ^
  "%src%gnss_persistence.c" "%src%..\Src\a3_codec.c" "%src%..\Vendor\monocypher.c" ^
  "%tf%\Core\Src\tf_logic.c" "%tf%\Middlewares\FatFs\ff.c" /Fe:gnss_persistence.exe /link /INCREMENTAL:NO
if not "%errorlevel%"=="0" goto finish
"%work%\gnss_persistence.exe"
set "result=%errorlevel%"
:finish
del /q "%work%\*.obj" "%work%\gnss_persistence.exe" 2>nul
popd
rmdir "%work%" || exit /b 1
exit /b %result%
