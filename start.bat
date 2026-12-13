@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Nobatyar
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Opening the download page: install the LTS version, then run this file again.
  start https://nodejs.org
  pause
  exit /b 1
)
for /f "tokens=1 delims=." %%v in ('node -v') do set NV=%%v
set NV=%NV:v=%
if %NV% LSS 22 (
  echo Your Node.js is too old ^(need 22 or newer^). Install the LTS version from https://nodejs.org and run this again.
  start https://nodejs.org
  pause
  exit /b 1
)
if exist sms-settings.bat call sms-settings.bat
if exist payment-settings.bat call payment-settings.bat
set DB_PATH=%~dp0nobatyar.db
if not exist nobatyar.db (
  echo First run: creating the demo salon and the owner account.
  set /p OWNER_PASSWORD=Choose an owner password ^(min 8 characters^): 
  if not defined OWNER_PHONE set OWNER_PHONE=09121234567
  node --disable-warning=ExperimentalWarning src\seed.js
  if errorlevel 1 ( echo Setup failed. & del nobatyar.db 2>nul & pause & exit /b 1 )
  set OWNER_PASSWORD=
)
echo.
echo Customer page : http://localhost:3000/book/leila
echo Owner panel   : http://localhost:3000/panel   ^(phone 09121234567^)
echo Close this window to stop the server.
echo.
start "" http://localhost:3000/panel
node --disable-warning=ExperimentalWarning src\server.js
pause
