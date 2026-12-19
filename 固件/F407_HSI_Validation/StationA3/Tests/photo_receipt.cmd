@echo off
setlocal
pushd "%~dp0" || exit /b 1
where.exe cl.exe >nul 2>&1 || call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 exit /b 1
set "TF=..\..\..\F407_TF_Validation"
set "J2=..\..\..\F407_Camera_J2_Validation"
set "work=%TEMP%\a3-receipt-%RANDOM%-%RANDOM%"
mkdir "%work%" || exit /b 1
set "result=1"
node --permission --allow-fs-read=* photo_receipt.mjs > "%work%\vectors.bin"
if errorlevel 1 goto finish
  if not errorlevel 0 goto finish
for %%B in (768 1024) do (
  cl /nologo /O2 /std:c11 /WX /W3 /UNDEBUG /TC /DA3_RECEIPT_BYTES=%%B /DA3_MEDIA_LAB /DA3_BRIDGE_LAB /DA3_FIXTURE /I..\R2 /I..\Inc /I..\..\StationA2\Inc /I..\..\Station\Inc /Fo"%work%\\" /I. /I..\Vendor /I..\..\Station\Tests /I%TF%\Core\Inc /I%TF%\Middlewares\FatFs photo_receipt.c ..\R2\photo_rx.c ..\R2\media_v1.c ..\R2\photo_v1.c ..\R2\control_v1.c ..\R2\store_v1.c ..\Src\a3_codec.c ..\Vendor\monocypher.c %J2%\Src\jpeg_find.c %TF%\Core\Src\tf_logic.c %TF%\Middlewares\FatFs\ff.c /c
  if errorlevel 1 goto finish
  if not errorlevel 0 goto finish
  cl /nologo /O2 /std:c11 /WX /W3 /UNDEBUG /TC /DA3_RECEIPT_BYTES=%%B /DA3_MEDIA_LAB /DA3_BRIDGE_LAB /DA3_FIXTURE /I..\R2 /I..\Inc /I..\..\Station\Inc /Fo"%work%\parser.obj" /c ..\R2\photo_receipt.c
  if errorlevel 1 goto finish
  if not errorlevel 0 goto finish
  link /NOLOGO /INCREMENTAL:NO /OUT:"%work%\receipt.exe" "%work%\*.obj"
  if errorlevel 1 goto finish
  if not errorlevel 0 goto finish
  "%work%\receipt.exe" < "%work%\vectors.bin"
  if errorlevel 1 goto finish
  if not errorlevel 0 goto finish
)
set "result=0"
:finish
del /q "%work%\*.obj" "%work%\vectors.bin" "%work%\receipt.exe" 2>nul
rmdir "%work%" || exit /b 1
popd
exit /b %result%
