@echo off
chcp 65001 >nul
title Relay Eval

cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  [錯誤] 找不到 Node.js
  echo.
  echo  請先安裝 Node 18 以上版本：https://nodejs.org
  echo  安裝後重開這個視窗再試一次。
  echo.
  pause
  exit /b 1
)

echo.
echo   Relay Eval 啟動中...
echo   瀏覽器打開 http://127.0.0.1:7331
echo.
echo   關閉視窗或按 Ctrl+C 結束
echo.

node src/server.mjs %*
pause
