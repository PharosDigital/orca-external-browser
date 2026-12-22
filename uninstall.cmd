@echo off
rem Orca External Browser - desinstallation (options : --purge, --keep-extension)
setlocal
node "%~dp0bridge\scripts\uninstall.js" %*
exit /b %ERRORLEVEL%
