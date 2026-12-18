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

rem Ключ подписи обновлений лежит вне репозитория (см. .tauri в профиле).
rem Без него сборка не подпишет артефакт обновления и упадёт.
if exist "%USERPROFILE%\.tauri\moneta-updater.key" (
  set /p TAURI_SIGNING_PRIVATE_KEY=<"%USERPROFILE%\.tauri\moneta-updater.key"
  set "TAURI_SIGNING_PRIVATE_KEY_PASSWORD="
) else (
  echo ВНИМАНИЕ: не найден ключ подписи обновлений %USERPROFILE%\.tauri\moneta-updater.key
  echo Сборка установщика возможна, но артефакт обновления подписан не будет.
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
