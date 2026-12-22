@echo off
rem Orca External Browser - recharge l'extension apres une mise a jour (options : --browser neon^|chrome, --force)
setlocal
node "%LOCALAPPDATA%\orca-external-browser\bridge\scripts\reload-extension.js" %*
exit /b %ERRORLEVEL%
