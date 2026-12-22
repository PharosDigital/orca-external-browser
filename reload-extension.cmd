@echo off
rem Orca External Browser - recharge l'extension apres une mise a jour (options : --browser neon^|chrome, --force)
setlocal
rem Lance par double-clic (cmd /c) : on garde la fenetre ouverte a la fin pour lire le resultat.
set "OEB_PAUSE="
set "OEB_CCL=%cmdcmdline:"=%"
if /i not "%OEB_CCL: /c =%"=="%OEB_CCL%" set "OEB_PAUSE=1"
set "OEB_RC="
where node >nul 2>nul || (
  echo.
  echo Node.js est introuvable sur cet ordinateur.
  echo Installez la version LTS depuis https://nodejs.org puis relancez ce fichier.
  set "OEB_RC=1"
)
if not defined OEB_RC node "%LOCALAPPDATA%\orca-external-browser\bridge\scripts\reload-extension.js" %*
if not defined OEB_RC set "OEB_RC=%ERRORLEVEL%"
if "%OEB_RC%" neq "0" (
  echo.
  echo Le rechargement a echoue : lisez le message ci-dessus.
)
if defined OEB_PAUSE (
  echo.
  pause
)
exit /b %OEB_RC%
