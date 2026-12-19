@echo off
setlocal
rem Only the public host fixture. Compile in a fresh temporary directory.
set "cloud=%~dp0.."
for /d %%F in ("%cloud%\..\..\*") do if exist "%%~fF\F407_HSI_Validation\StationA3\Tests\control_host.c" set "a=%%~fF\F407_HSI_Validation\StationA3"
if not "%~1"=="" set "a=%~f1"
if not exist "%a%\Tests\control_host.c" (echo Pass the StationA3 directory as argument 1 & exit /b 1)
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 exit /b 1
set "work=%TEMP%\cloud-r2-%RANDOM%-%RANDOM%"
mkdir "%work%" || exit /b 1
pushd "%work%" || exit /b 1
set "tf=%a%\..\..\F407_TF_Validation"
set "cam=%a%\..\..\F407_Camera_J2_Validation"
cl /nologo /O2 /std:c11 /WX /TC /DA3_BRIDGE_LAB /DA3_FIXTURE /W3 /I"%a%\R2" /I"%a%\Inc" /I"%a%\..\StationA2\Inc" /I"%a%\..\Station\Inc" /I"%a%\Tests" /I"%a%\Vendor" /I"%a%\..\Station\Tests" /I"%tf%\Core\Inc" /I"%tf%\Middlewares\FatFs" "%a%\Tests\control_host.c" "%a%\R2\control_v1.c" "%a%\R2\store_v1.c" "%a%\Src\a3_codec.c" "%a%\Vendor\monocypher.c" "%cam%\Src\jpeg_find.c" "%tf%\Core\Src\tf_logic.c" "%tf%\Middlewares\FatFs\ff.c" /Fecontrol.exe /link /INCREMENTAL:NO
if errorlevel 1 goto fail
node "%cloud%\tools\r2-c-check.mjs" "%work%\control.exe"
if errorlevel 1 goto fail
node "%cloud%\tools\r2-ready-c.mjs" "%work%\control.exe"
if errorlevel 1 goto fail
for %%F in (control.exe control_host.obj control_v1.obj store_v1.obj a3_codec.obj monocypher.obj jpeg_find.obj tf_logic.obj ff.obj) do if exist "%%F" del "%%F"
popd
rmdir "%work%"
exit /b 0
:fail
popd
echo R2 C check failed, diagnostic build left in %work%
exit /b 1
