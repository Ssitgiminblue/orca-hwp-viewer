@echo off
chcp 65001 >nul
setlocal EnableExtensions

set "SCRIPT_DIR=%~dp0"
if "%SCRIPT_DIR:~-1%"=="\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"

set "USE_GITHUB=0"
set "NO_PAUSE=0"
for %%A in (%*) do (
  if /I "%%~A"=="--github" set "USE_GITHUB=1"
  if /I "%%~A"=="--no-pause" set "NO_PAUSE=1"
)

set "ORCA="
for /f "delims=" %%I in ('where orca 2^>nul') do (
  if not defined ORCA set "ORCA=%%~fI"
)

if not defined ORCA (
  for %%P in (
    "%LOCALAPPDATA%\Programs\Orca\resources\bin\orca.exe"
    "%LOCALAPPDATA%\Programs\Orca\resources\bin\orca.cmd"
    "%LOCALAPPDATA%\Orca\resources\bin\orca.exe"
    "%ProgramFiles%\Orca\resources\bin\orca.exe"
    "%ProgramFiles(x86)%\Orca\resources\bin\orca.exe"
    "%APPDATA%\npm\orca.cmd"
    "%USERPROFILE%\.local\bin\orca.exe"
  ) do (
    if not defined ORCA if exist "%%~P" set "ORCA=%%~P"
  )
)

if not defined ORCA (
  for /d %%D in ("%LOCALAPPDATA%\Programs\*Orca*") do (
    if not defined ORCA if exist "%%~fD\resources\bin\orca.exe" set "ORCA=%%~fD\resources\bin\orca.exe"
    if not defined ORCA if exist "%%~fD\resources\bin\orca.cmd" set "ORCA=%%~fD\resources\bin\orca.cmd"
  )
)

if not defined ORCA (
  echo [오류] Orca CLI를 찾을 수 없습니다.
  echo Orca 데스크톱이 설치되어 있는지 확인하거나,
  echo Orca 앱 내장 터미널에서 아래 명령을 직접 실행해 주세요:
  echo   orca plugin install Ssitgiminblue/orca-hwp-viewer
  set "FINAL_CODE=1"
  goto :end
)

if "%USE_GITHUB%"=="1" (
  set "TARGET=Ssitgiminblue/orca-hwp-viewer"
) else if exist "%SCRIPT_DIR%\orca-plugin.json" (
  set "TARGET=%SCRIPT_DIR%"
) else (
  set "TARGET=Ssitgiminblue/orca-hwp-viewer"
)

echo 한글 뷰어·편집기 설치를 진행합니다...
echo 대상: %TARGET%
echo.

set "TMPLOG=%TEMP%\orca-hwp-viewer-install-%RANDOM%%RANDOM%.log"
set "SYSTEM_ON_TRIED=0"

:try_install
"%ORCA%" plugin install "%TARGET%" > "%TMPLOG%" 2>&1
set "RC=%ERRORLEVEL%"
if exist "%TMPLOG%" type "%TMPLOG%"

if "%RC%"=="0" goto :verify_and_finish

if "%SYSTEM_ON_TRIED%"=="0" (
  findstr /i "plugin_system_disabled" "%TMPLOG%" >nul 2>&1
  if not errorlevel 1 (
    set "SYSTEM_ON_TRIED=1"
    echo.
    set "ANS_SYS="
    set /p "ANS_SYS=Orca 플러그인 기능이 꺼져 있습니다. 지금 켤까요? [Y/n]: "
    if "%ANS_SYS%"=="" goto :enable_system
    if /I "%ANS_SYS%"=="y" goto :enable_system
    if /I "%ANS_SYS%"=="yes" goto :enable_system
    echo.
    echo [안내] Orca Settings 에서 Turn on plugins 를 켠 뒤 다시 실행해 주세요.
    set "FINAL_CODE=%RC%"
    goto :cleanup
  )
)

if "%RC%"=="3" (
  set "FP="
  for /f "usebackq delims=" %%F in (`powershell -NoProfile -Command "$t = Get-Content -Raw -Encoding UTF8 '%TMPLOG%'; if ($t -match '--approve\s+([A-Za-z0-9_+=/.-]+)') { $matches[1] } elseif ($t -match 'Fingerprint:\s*([A-Za-z0-9_+=/.-]+)') { $matches[1] }" 2^>nul`) do (
    set "FP=%%F"
  )
  if not defined FP (
    echo.
    echo [안내] 위 출력에 표시된 --approve ^<fingerprint^> 명령을 실행해 권한을 승인해 주세요.
    set "FINAL_CODE=3"
    goto :cleanup
  )

  echo.
  set "ANS="
  set /p "ANS=위 권한을 승인하고 설치를 완료할까요? [y/N]: "
  if /I "%ANS%"=="y" goto :do_approve
  if /I "%ANS%"=="yes" goto :do_approve

  echo.
  echo [안내] 승인이 취소되었습니다. 나중에 아래 명령으로 직접 승인할 수 있습니다:
  echo   "%ORCA%" plugin install "%TARGET%" --approve "%FP%"
  set "FINAL_CODE=3"
  goto :cleanup
)

echo.
echo [오류] 설치 중 문제가 발생했습니다. ^(종료 코드: %RC%^)
echo Orca 데스크톱 앱이 실행 중인지 확인한 뒤 다시 시도하거나,
echo Settings - Plugins - Development folders 에서 아래 폴더를 추가할 수 있습니다:
echo   %TARGET%
set "FINAL_CODE=%RC%"
goto :cleanup

:enable_system
echo.
"%ORCA%" plugin system on
if errorlevel 1 (
  set "FINAL_CODE=%ERRORLEVEL%"
  goto :cleanup
)
echo.
goto :try_install

:do_approve
echo.
"%ORCA%" plugin install "%TARGET%" --approve "%FP%"
set "RC2=%ERRORLEVEL%"
if "%RC2%"=="0" goto :verify_and_finish
set "FINAL_CODE=%RC2%"
goto :cleanup

:verify_and_finish
echo.
"%ORCA%" plugin list > "%TMPLOG%" 2>&1
set "REG_LINE="
for /f "delims=" %%L in ('findstr /i "hwp-viewer" "%TMPLOG%" 2^>nul') do (
  if not defined REG_LINE set "REG_LINE=%%L"
)
if defined REG_LINE (
  echo [확인] Orca 등록 상태: %REG_LINE%
) else (
  echo [안내] orca plugin list 에서 hwp-viewer 가 확인되지 않으면
  echo Orca를 재시작하거나 Settings - Plugins - Development folders 에 아래 폴더를 추가해 주세요:
  echo   %TARGET%
)
echo.
echo [완료] 설치가 끝났습니다. 이제 Orca에서 .hwp / .hwpx / .hml 파일을 열 수 있습니다.
set "FINAL_CODE=0"

:cleanup
if exist "%TMPLOG%" del /f /q "%TMPLOG%" >nul 2>&1

:end
if "%NO_PAUSE%"=="0" (
  echo.
  pause
)
exit /b %FINAL_CODE%
