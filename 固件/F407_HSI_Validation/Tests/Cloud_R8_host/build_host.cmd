@echo off
call "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 exit /b 1
if not exist build\mpub mkdir build\mpub
if not exist build\mpubex mkdir build\mpubex
set SRC=..\..\Core\Src\air780_mqtt.c ..\..\Core\Src\cloud_report.c ..\..\Core\Src\rs485_probe_test.c cloud_host.c
rem Default build: AT+MPUB with the official \22 escape (CLOUD_USE_MPUBEX=0).
cl /nologo /std:c11 /W4 /WX /TC /DCLOUD_G2_ENABLED=0 /FIhal_host_stub.h /I. /I..\..\Core\Inc %SRC% /Fobuild\mpub\ /Febuild\cloud_host.exe /link /INCREMENTAL:NO
if errorlevel 1 exit /b 1
rem Optional build: AT+MPUBEX fixed-length publish (CLOUD_USE_MPUBEX=1).
cl /nologo /std:c11 /W4 /WX /TC /DCLOUD_G2_ENABLED=0 /DCLOUD_USE_MPUBEX=1 /FIhal_host_stub.h /I. /I..\..\Core\Inc %SRC% /Fobuild\mpubex\ /Febuild\cloud_host_mpubex.exe /link /INCREMENTAL:NO
if errorlevel 1 exit /b 1
rem G2 integrated acquisition, ACK topic and report scheduler, using MPUB.
if not exist build\g2 mkdir build\g2
cl /nologo /std:c11 /W4 /WX /TC /DCLOUD_G2_ENABLED=1 /FIhal_host_stub.h /I. /I..\..\Core\Inc %SRC% ..\..\Core\Src\gnss_g2.c /Fobuild\g2\ /Febuild\cloud_host_g2.exe /link /INCREMENTAL:NO
exit /b %ERRORLEVEL%
