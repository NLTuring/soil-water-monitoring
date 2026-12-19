@echo off
setlocal
cd /d "%~dp0"
if not exist build mkdir build
call "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" > build\environment.log 2>&1
if errorlevel 1 exit /b 1
rem T1 logic (unchanged suite)
cl /nologo /W4 /WX /std:c11 /TC /I"..\..\Core\Inc" /I"..\..\Middlewares\FatFs" test_tf.c ..\..\Core\Src\tf_test.c ..\..\Core\Src\tf_logic.c /Fo"build\\" /Fe"build\test_tf.exe" > build\build.log 2>&1
if errorlevel 1 (
  type build\build.log
  exit /b 1
)
rem T2 logic with small sizes so the in-memory card fills quickly
if not exist build\t2 mkdir build\t2
cl /nologo /W4 /WX /std:c11 /TC /I"..\..\Core\Inc" /I"..\..\Middlewares\FatFs" /DTF_T2_SPEED_BYTES=40996UL /DTF_T2_ENDURE_BYTES=16384UL /DTF_T2_CAP_FILE_BYTES=262176UL /DTF_T2_CAP_MIN_KIB=8UL /DTF_T2_RESERVE_KIB=256UL test_t2.c ..\..\Core\Src\tf_t2.c ..\..\Core\Src\tf_logic.c /Fo"build\t2\\" /Fe"build\test_t2.exe" > build\build_t2.log 2>&1
if errorlevel 1 (
  type build\build_t2.log
  exit /b 1
)
build\test_tf.exe > build\test.log 2>&1
set tf_result=%errorlevel%
type build\test.log
build\test_t2.exe > build\test_t2.log 2>&1
set t2_result=%errorlevel%
type build\test_t2.log
if not %tf_result%==0 exit /b %tf_result%
exit /b %t2_result%
