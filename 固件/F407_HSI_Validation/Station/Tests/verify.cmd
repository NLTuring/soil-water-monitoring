@echo off
setlocal
pushd "%~dp0"
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if not "%errorlevel%"=="0" goto fail
if not exist run_build mkdir run_build
cl /nologo /std:c11 /O2 /W4 /WX /TC /Iprobe /I..\Inc /Forun_build\ /Ferun_build\probe.exe ..\Src\station_probe.c probe\test.c /link /INCREMENTAL:NO
if not "%errorlevel%"=="0" goto fail
run_build\probe.exe
if not "%errorlevel%"=="0" goto fail
call time_host.cmd
if not "%errorlevel%"=="0" goto fail
call log_host.cmd
if not "%errorlevel%"=="0" goto fail
cl /nologo /std:c11 /O2 /W4 /WX /TC /I..\Inc /Forun_build\ /Ferun_build\integration.exe ..\Src\station.c integration.c /link /INCREMENTAL:NO
if not "%errorlevel%"=="0" goto fail
run_build\integration.exe
if not "%errorlevel%"=="0" goto fail
call end_to_end.cmd
if not "%errorlevel%"=="0" goto fail
python -B log_dump_test.py
if not "%errorlevel%"=="0" goto fail
python -B check_release.py %1
if not "%errorlevel%"=="0" goto fail
echo PASS A1 offline verification. No board or physical card accessed.
popd
exit /b 0
:fail
echo A1 offline verification FAILED.
popd
exit /b 1
