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
  ) do (
    if not defined ORCA if exist "%%~P" set "ORCA=%%~P"
  )
)

if not defined ORCA (
  echo [오류] Orca CLI^(orca^)를 찾을 수 없습니다.
  echo Orca 데스크톱^(^>= 1.4.248^)이 설치되어 있는지 확인하거나,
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

echo 한글 뷰어·편집기^(orca-hwp-viewer^) 설치를 진행합니다...
echo 대상: %TARGET%
echo.

set "TMPLOG=%TEMP%\orca-hwp-viewer-install-%RANDOM%%RANDOM%.log"
"%ORCA%" plugin install "%TARGET%" > "%TMPLOG%" 2>&1
set "RC=%ERRORLEVEL%"
if exist "%TMPLOG%" type "%TMPLOG%"

if "%RC%"=="0" (
  echo.
  echo [완료] 설치되었습니다. 이제 Orca에서 .hwp / .hwpx / .hml 파일을 열 수 있습니다.
  set "FINAL_CODE=0"
  goto :cleanup
)

if "%RC%"=="3" (
  set "FP="
  for /f "usebackq delims=" %%F in (`powershell -NoProfile -Command "$m = Select-String -Path '%TMPLOG%' -Pattern '--approve\s+([A-Za-z0-9_+=/.-]+)' | Select-Object -First 1; if ($m) { $m.Matches[0].Groups[1].Value }" 2^>nul`) do (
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
echo [오류] 설치 중 문제가 발생했습니다 ^(종료 코드: %RC%^).
set "FINAL_CODE=%RC%"
goto :cleanup

:do_approve
echo.
"%ORCA%" plugin install "%TARGET%" --approve "%FP%"
set "RC2=%ERRORLEVEL%"
if "%RC2%"=="0" (
  echo.
  echo [완료] 권한 승인 및 설치가 완료되었습니다.
  set "FINAL_CODE=0"
) else (
  set "FINAL_CODE=%RC2%"
)

:cleanup
if exist "%TMPLOG%" del /f /q "%TMPLOG%" >nul 2>&1

:end
if "%NO_PAUSE%"=="0" (
  echo.
  pause
)
exit /b %FINAL_CODE%
