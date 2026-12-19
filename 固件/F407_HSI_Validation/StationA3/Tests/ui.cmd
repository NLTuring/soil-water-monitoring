@echo off
setlocal
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 exit /b 1
pushd "%~dp0"
set "OUT=%TEMP%\A3UI-%RANDOM%-%RANDOM%"
mkdir "%OUT%" || goto fail
set "TF=..\..\..\F407_TF_Validation\Core"
set "A1=..\..\Station"
cl /nologo /std:c11 /W4 /WX /O2 /TC /DSTATION_TIME_TEST /I..\Inc /I%A1%\Inc /I%A1%\Tests /I%TF%\Inc /I..\..\..\F407_Screen_Validation\Core\Inc ui.c ..\Src\a3_ui_jpeg.c %A1%\Src\station_time.c %TF%\Src\tf_logic.c /Fo"%OUT%\\" /Fe"%OUT%\ui.exe" /link /INCREMENTAL:NO
if errorlevel 1 goto fail
python -c "import pathlib,subprocess,sys; files=sorted(pathlib.Path('../../../..').glob('*/2026-12-02_*J1*/IMG0000?.JPG')); subprocess.run([sys.argv[1],*files],check=True)" "%OUT%\ui.exe"
if errorlevel 1 goto fail
popd
exit /b 0
:fail
popd
exit /b 1
