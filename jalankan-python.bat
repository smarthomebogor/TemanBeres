@echo off
title TemanBeres - Python Health Check & Rekap CSV
cd /d "%~dp0"

where python >nul 2>nul
if errorlevel 1 (
  echo Python belum terpasang. Pasang dari https://www.python.org/downloads/
  pause
  exit /b 1
)

echo === 1. Cek Kesehatan Layanan & Konfigurasi ===
python python\health_check.py
echo.
echo === 2. Rekap Pesanan & Ekspor CSV ===
python python\cli.py rekap --csv
echo.
pause
