@echo off
rem Orca External Browser - installation (serveur local + extension + demarrage automatique)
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
if not defined OEB_RC if not exist "%~dp0bridge\scripts\install.js" (
  echo.
  echo Fichiers introuvables a cote de ce script.
  echo Si vous l'avez ouvert depuis le ZIP telecharge : clic droit sur le ZIP, Extraire tout, puis relancez-le depuis le dossier extrait.
  set "OEB_RC=1"
)
if not defined OEB_RC node "%~dp0bridge\scripts\install.js" %*
if not defined OEB_RC set "OEB_RC=%ERRORLEVEL%"
if "%OEB_RC%" neq "0" (
  echo.
  echo L'installation a echoue : lisez le message ci-dessus.
)
if defined OEB_PAUSE (
  echo.
  pause
)
exit /b %OEB_RC%
