@echo off
chcp 65001 >nul
title Caja Flip-Top Studio v3
cd /d "%~dp0"

set "PORT=8765"
set "URL=http://127.0.0.1:%PORT%"

:: Detectar Python disponible en Windows
set "PY_CMD="
where python >nul 2>&1 && set "PY_CMD=python"
if not defined PY_CMD (
    where py >nul 2>&1 && set "PY_CMD=py -3"
)
if not defined PY_CMD (
    where python3 >nul 2>&1 && set "PY_CMD=python3"
)

if not defined PY_CMD (
    echo.
    echo [ERROR] No se encontro Python instalado en este equipo.
    echo Instala Python desde https://www.python.org/downloads/ y vuelve a intentar.
    echo.
    pause
    exit /b 1
)

echo ============================================================
echo   Caja Flip-Top Studio v3 - Servidor Local
echo ============================================================
echo.
echo   Abriendo en el navegador: %URL%
echo   (Deja esta ventana abierta mientras disenas;
echo    al cerrarla se apaga el servidor automaticamente.)
echo.

:: Abrir el navegador despues de 1 segundo para dar tiempo a que levante el puerto
start "" cmd /c "timeout /t 1 /nobreak >nul && start "" "%URL%""

%PY_CMD% -m http.server %PORT% --bind 127.0.0.1
