@echo off
rem Orca External Browser - installation (bridge + extension + demarrage automatique)
setlocal
where node >nul 2>nul || (echo Node.js introuvable : installez Node 20+ & exit /b 1)
node "%~dp0bridge\scripts\install.js" %*
exit /b %ERRORLEVEL%
