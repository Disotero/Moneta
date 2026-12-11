@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title Moneta — сборка установщика

where node >nul 2>nul || (echo Не найден Node.js. Установите https://nodejs.org/ & pause & exit /b 1)
where npm >nul 2>nul || (echo Не найден npm. Переустановите Node.js. & pause & exit /b 1)
where cargo >nul 2>nul || (echo Не найден Rust/Cargo. Установите https://rustup.rs/ & pause & exit /b 1)

if not exist "node_modules\.bin\tauri.cmd" (
  echo Устанавливаю зависимости...
  call npm ci || (echo Ошибка установки зависимостей. & pause & exit /b 1)
)

echo Собираю установщик Moneta. Первый раз это может занять несколько минут...
call npm run tauri build
if errorlevel 1 (
  echo Сборка завершилась с ошибкой. Смотрите сообщения выше.
  pause
  exit /b 1
)

echo.
echo Готово. Установщики находятся в:
echo src-tauri\target\release\bundle\nsis\
echo src-tauri\target\release\bundle\msi\
explorer "%~dp0src-tauri\target\release\bundle"
pause
endlocal
