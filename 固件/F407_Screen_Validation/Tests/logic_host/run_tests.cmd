@echo off
setlocal
call "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 exit /b 1
pushd "%~dp0"
if not exist build mkdir build
pushd build
cl /nologo /W4 /WX /std:c11 /TC /I"../../../Core/Inc" "../../../Core/Src/screen_logic.c" "../test_screen_logic.c" /Fe:screen_logic_tests.exe >build.log 2>&1
if errorlevel 1 (
  type build.log
  popd
  popd
  exit /b 1
)
type build.log
screen_logic_tests.exe >test.log 2>&1
set "screen_test_result=%errorlevel%"
type test.log
popd
popd
exit /b %screen_test_result%
