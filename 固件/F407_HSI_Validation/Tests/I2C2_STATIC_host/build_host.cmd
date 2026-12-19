@echo off
setlocal
call "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 exit /b 1
for %%m in (7 8) do (
  if not exist build\r%%m mkdir build\r%%m
  cl /nologo /std:c11 /W4 /WX /TC /DAPP_AIR_MODE=%%m /FIhal_host_stub.h /I. /I..\..\Core\Inc ..\..\Core\Src\i2c2_static_diag.c ..\..\Core\Src\usart1_test.c static_diag_host.c /Fobuild\r%%m\ /Febuild\r%%m\static_diag_host.exe /link /INCREMENTAL:NO
  if errorlevel 1 exit /b 1
)
exit /b 0
