@echo off
title Temanberes ONLINE
cd /d "%~dp0"

echo ==========================================
echo   Temanberes - menyalakan situs ONLINE
echo ==========================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js belum terpasang.
  echo Pasang versi LTS dari https://nodejs.org lalu jalankan file ini lagi.
  start "" https://nodejs.org
  pause
  exit /b 1
)

node -e "process.exit(typeof process.loadEnvFile==='function'?0:1)" >nul 2>nul
if errorlevel 1 (
  echo Versi Node.js terlalu lama. Dibutuhkan 20.12 atau lebih baru.
  echo Perbarui dari https://nodejs.org lalu jalankan file ini lagi.
  pause
  exit /b 1
)

if not exist node_modules (
  echo Memasang paket untuk pertama kali, mohon tunggu...
  call npm install
  if errorlevel 1 (
    echo.
    echo npm install gagal. Cek koneksi internet lalu coba lagi.
    pause
    exit /b 1
  )
)

if not exist .env (
  copy .env.example .env >nul
  echo File .env dibuat dari .env.example. Isi SMTP di file itu untuk mengaktifkan email.
  echo.
)

node online.mjs
echo.
echo Situs berhenti.
pause
