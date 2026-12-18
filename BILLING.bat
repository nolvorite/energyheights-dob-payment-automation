@echo off
rem EnergidashGPT Billing: update the billing and card details in .env, then restart npm run dev in EnergidashGPT.
setlocal
cd /d "%~dp0"
if /i "%~1"=="run" goto :run

rem Open in Windows Terminal when it's installed, like EnergidashGPT.
where wt >nul 2>nul
if errorlevel 1 goto :run
start "" wt --title "EnergidashGPT Billing" -d "%~dp0." cmd /c "%~f0" run
goto :eof

:run
chcp 65001 >nul
title EnergidashGPT Billing
where node >nul 2>nul
if errorlevel 1 goto :no_node
node --no-deprecation --no-warnings "%~dp0tools\billing-cli.mjs"
echo.
pause
goto :eof

:no_node
echo Node.js is not installed. Install it from https://nodejs.org and run this again.
echo.
pause
exit /b 1
