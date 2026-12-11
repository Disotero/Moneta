@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title Moneta — запуск

 echo.
 echo  ========================================
 echo             MONETA
 echo       Личный учёт финансов
 echo  ========================================
 echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [ОШИБКА] Не найден Node.js.
  echo Установите Node.js LTS: https://nodejs.org/
  echo Затем запустите START_MONETA.bat снова.
  pause
  exit /b 1
)

where npm >nul 2>nul
if errorlevel 1 (
  echo [ОШИБКА] Не найден npm. Переустановите Node.js LTS.
  pause
  exit /b 1
)

where cargo >nul 2>nul
if errorlevel 1 (
  echo [ОШИБКА] Не найден Rust/Cargo.
  echo.
  echo Для запуска настольной версии сначала установите Rust:
  echo https://rustup.rs/
  echo При установке выберите стандартный MSVC toolchain.
  echo Также нужны Microsoft C++ Build Tools и WebView2 Runtime.
  echo После установки перезагрузите терминал и запустите этот файл снова.
  pause
  exit /b 1
)

if not exist "node_modules\.bin\tauri.cmd" (
  echo [1/2] Устанавливаю зависимости проекта. Это нужно только при первом запуске...
  call npm ci
  if errorlevel 1 (
    echo.
    echo [ОШИБКА] Не удалось установить зависимости.
    echo Проверьте подключение к интернету и повторите запуск.
    pause
    exit /b 1
  )
) else (
  echo [1/2] Зависимости уже установлены.
)

echo.
echo [2/2] Запускаю Moneta. При первом запуске сборка может занять несколько минут.
echo Для закрытия приложения закройте его окно или нажмите Ctrl+C здесь.
echo.
call npm run tauri dev
if errorlevel 1 (
  echo.
  echo [ОШИБКА] Moneta не удалось запустить.
  echo Проверьте сообщения выше. Подробности и требования указаны в README.md.
  pause
  exit /b 1
)

endlocal
