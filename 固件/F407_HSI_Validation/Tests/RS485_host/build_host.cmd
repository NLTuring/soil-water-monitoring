@echo off
call "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 exit /b 1
cl /nologo /std:c11 /W4 /WX /TC /FIhal_host_stub.h /I. /I..\..\Core\Inc ..\..\Core\Src\rs485_probe_test.c rs485_host.c /Fobuild\ /Febuild\rs485_host.exe /link /INCREMENTAL:NO
exit /b %ERRORLEVEL%
