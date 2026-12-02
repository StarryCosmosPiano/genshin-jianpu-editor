@echo off
setlocal
set "YUANQIN_NODE=%~dp0runtime\node.exe"
if exist "%YUANQIN_NODE%" goto run
where node.exe >nul 2>nul
if errorlevel 1 goto missing
set "YUANQIN_NODE=node.exe"
:run
"%YUANQIN_NODE%" "%~dp0portable-server.mjs" %*
set "YUANQIN_EXIT=%ERRORLEVEL%"
if not "%YUANQIN_EXIT%"=="0" pause
exit /b %YUANQIN_EXIT%
:missing
echo Node.js was not found. Extract the full Windows portable package first.
echo The package should contain runtime\node.exe, or Node.js 18+ must be installed.
pause
exit /b 1
