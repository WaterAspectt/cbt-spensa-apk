@echo off
title Build CBT-SPENSA-EXAM.apk (Android Kiosk Client)
echo ============================================================
echo   Merakit CBT-SPENSA-EXAM.apk (Android Kiosk Lock Client)
echo ============================================================

echo Menyinkronkan aset ujian terbaru dari folder web-guru ke android-apk...
copy /Y "..\web-guru\ujian.html" "app\src\main\assets\ujian.html" >nul
copy /Y "..\web-guru\logo-smpn1.png" "app\src\main\assets\logo-smpn1.png" >nul
copy /Y "..\web-guru\css\spensa-theme.css" "app\src\main\assets\css\spensa-theme.css" >nul
copy /Y "..\web-guru\js\ujian.js" "app\src\main\assets\js\ujian.js" >nul
copy /Y "..\web-guru\js\firebase-config.js" "app\src\main\assets\js\firebase-config.js" >nul

if exist "gradlew.bat" (
    call gradlew.bat assembleRelease
) else (
    gradle assembleRelease
)

if exist "app\build\outputs\apk\release\app-release.apk" (
    copy /Y "app\build\outputs\apk\release\app-release.apk" "CBT-SPENSA-EXAM.apk" >nul
    echo.
    echo ============================================================
    echo   SELESAI! File .apk siap diinstal di HP Android:
    echo   android-apk\CBT-SPENSA-EXAM.apk
    echo ============================================================
) else (
    echo.
    echo Jika Gradle/Android SDK belum terpasang di PC, buka folder android-apk
    echo di Android Studio lalu klik menu: Build -^> Build Bundle(s) / APK(s) -^> Build APK(s)
    echo atau unggah ke GitHub untuk build otomatis lewat GitHub Actions.
)
pause
