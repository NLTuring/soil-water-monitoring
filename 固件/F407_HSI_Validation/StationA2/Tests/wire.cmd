@echo off
setlocal
pushd "%~dp0"
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 goto fail
set "work=%TEMP%\a2wire-%RANDOM%-%RANDOM%"
mkdir "%work%" || goto fail
cl /nologo /std:c11 /O2 /W4 /WX /TC /I..\Inc /I..\..\Station\Inc /Fo"%work%\\" /Fe"%work%\wire.exe" ..\Src\a2_wire.c wire.c /link /INCREMENTAL:NO
if errorlevel 1 goto fail
node wire.mjs "%work%\wire.exe"
if errorlevel 1 goto fail
del /q "%work%\wire.exe" "%work%\wire.obj" "%work%\a2_wire.obj"
rmdir "%work%"
popd
exit /b 0
:fail
echo S1 wire checks failed.
popd
exit /b 1
