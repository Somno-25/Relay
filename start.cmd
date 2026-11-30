@echo off
chcp 65001 >nul
set ELECTRON_RUN_AS_NODE=
cd /d "%~dp0"
rem pass "." as the project dir; "%~dp0" ends with a backslash and turns
rem into \" inside quotes, which makes electron see an invalid path
start "" "%~dp0node_modules\electron\dist\electron.exe" .
