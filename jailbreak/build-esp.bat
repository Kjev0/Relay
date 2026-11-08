@echo off
call "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul 2>&1
cl /nologo /std:c++17 /EHsc /W4 esp-build.cpp /Fe:esp-build.exe /link user32.lib gdi32.lib
echo EXIT=%ERRORLEVEL%