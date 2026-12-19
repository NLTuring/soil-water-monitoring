@echo off
setlocal
pushd "%~dp0"
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 goto fail
for %%T in (air_check store wire broker retry e2e) do (
    echo --- %%T
    call %%T.cmd
    if errorlevel 1 goto fail
)
python -B check_release.py %1
if errorlevel 1 goto fail
echo PASS A2 local checks only. No live modem, physical TF, MCU or remote services.
popd
exit /b 0
:fail
echo FAILED A2 validation.
popd
exit /b 1
