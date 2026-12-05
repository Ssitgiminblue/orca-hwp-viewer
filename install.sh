#!/usr/bin/env bash
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
USE_GITHUB=0

for arg in "$@"; do
  case "$arg" in
    --github)
      USE_GITHUB=1
      ;;
  esac
done

find_orca() {
  if command -v orca >/dev/null 2>&1; then
    command -v orca
    return 0
  fi

  local candidate
  for candidate in \
    "/opt/homebrew/bin/orca" \
    "/usr/local/bin/orca" \
    "$HOME/.local/bin/orca" \
    "/Applications/Orca.app/Contents/Resources/bin/orca" \
    "$HOME/Applications/Orca.app/Contents/Resources/bin/orca"
  do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done

  local app
  for app in /Applications/*Orca*.app "$HOME"/Applications/*Orca*.app; do
    if [ -x "$app/Contents/Resources/bin/orca" ]; then
      printf '%s\n' "$app/Contents/Resources/bin/orca"
      return 0
    fi
  done

  if command -v mdfind >/dev/null 2>&1 && [ -z "${ORCA_SKIP_MDFIND:-}" ]; then
    while IFS= read -r app; do
      if [ -n "$app" ] && [ -x "$app/Contents/Resources/bin/orca" ]; then
        printf '%s\n' "$app/Contents/Resources/bin/orca"
        return 0
      fi
    done < <(mdfind "kMDItemCFBundleIdentifier == 'com.stablyai.orca'" 2>/dev/null || true)
  fi

  return 1
}

find_orca_app() {
  local cli="$1"
  case "$cli" in
    *.app/Contents/Resources/bin/orca)
      printf '%s\n' "${cli%/Contents/Resources/bin/orca}"
      return 0
      ;;
  esac
  local app
  for app in "/Applications/Orca.app" "$HOME/Applications/Orca.app" /Applications/*Orca*.app "$HOME"/Applications/*Orca*.app; do
    if [ -d "$app" ]; then
      printf '%s\n' "$app"
      return 0
    fi
  done
  return 1
}

extract_fingerprint() {
  local text="$1"
  local fp
  fp="$(printf '%s\n' "$text" | sed -nE 's/.*--approve[[:space:]]+([A-Za-z0-9_+=/.-]+).*/\1/p' | head -n 1)"
  if [ -z "$fp" ]; then
    fp="$(printf '%s\n' "$text" | sed -nE 's/.*Fingerprint:[[:space:]]*([A-Za-z0-9_+=/.-]+).*/\1/p' | head -n 1)"
  fi
  printf '%s' "$fp"
}

verify_registration() {
  local list_out matched key en_out en_rc fp ans
  list_out="$("$ORCA" plugin list 2>&1 || true)"
  matched="$(printf '%s\n' "$list_out" | grep 'hwp-viewer' | head -n 1 || true)"
  if [ -z "$matched" ]; then
    echo "[안내] orca plugin list에서 hwp-viewer가 아직 보이지 않습니다."
    echo "Orca를 재시작하거나 Settings -> Plugins -> Development folders에서 아래 폴더를 직접 추가해 주세요:"
    echo "  $TARGET"
    return 0
  fi

  if printf '%s\n' "$matched" | grep -qE '(^|[[:space:],])disabled([[:space:],]|$)'; then
    key="$(printf '%s\n' "$matched" | awk '{print $1}')"
    if [ -n "$key" ]; then
      en_out=""
      en_rc=0
      en_out="$("$ORCA" plugin enable "$key" 2>&1)" || en_rc=$?
      if [ "$en_rc" -eq 3 ]; then
        printf '%s\n' "$en_out"
        fp="$(extract_fingerprint "$en_out")"
        if [ -t 0 ] && [ -n "$fp" ]; then
          printf '비활성 상태인 플러그인을 활성화할까요? [y/N]: '
          read -r ans
          case "$ans" in
            y|Y|yes|YES)
              "$ORCA" plugin enable "$key" --approve "$fp" || true
              ;;
          esac
        fi
      fi
      list_out="$("$ORCA" plugin list 2>&1 || true)"
      matched="$(printf '%s\n' "$list_out" | grep 'hwp-viewer' | head -n 1 || true)"
    fi
  fi

  echo "[확인] Orca 등록 상태: $matched"
}

if ! ORCA="$(find_orca)"; then
  echo "[오류] Orca CLI(orca)를 찾을 수 없습니다."
  echo "Orca 데스크톱(>= 1.4.248)이 설치되어 있는지 확인하거나, Orca 내장 터미널에서 아래 명령을 실행하세요:"
  echo "  orca plugin install Ssitgiminblue/orca-hwp-viewer"
  exit 1
fi

if [ "$USE_GITHUB" = "1" ] || [ ! -f "$SCRIPT_DIR/orca-plugin.json" ]; then
  TARGET="Ssitgiminblue/orca-hwp-viewer"
else
  TARGET="$SCRIPT_DIR"
fi

echo "한글 뷰어·편집기(orca-hwp-viewer) 설치를 진행합니다..."
echo "대상: $TARGET"
echo ""

OUTPUT=""
RC=0
SYSTEM_ON_TRIED=0
LAUNCH_TRIED=0

while true; do
  OUTPUT=""
  RC=0
  OUTPUT="$("$ORCA" plugin install "$TARGET" 2>&1)" || RC=$?
  printf '%s\n' "$OUTPUT"

  if [ "$RC" -eq 0 ]; then
    echo ""
    verify_registration
    echo "[완료] 설치되었습니다. 이제 Orca에서 .hwp / .hwpx / .hml 파일을 열 수 있습니다."
    exit 0
  fi

  if [ "$SYSTEM_ON_TRIED" = "0" ] && printf '%s\n' "$OUTPUT" | grep -qi 'plugin_system_disabled'; then
    SYSTEM_ON_TRIED=1
    if [ -t 0 ]; then
      echo ""
      printf 'Orca 플러그인 기능이 꺼져 있습니다. 지금 켤까요? (orca plugin system on) [Y/n]: '
      read -r ANS_SYS
      case "$ANS_SYS" in
        ""|y|Y|yes|YES)
          echo ""
          if "$ORCA" plugin system on; then
            echo ""
            continue
          fi
          ;;
      esac
    else
      echo ""
      echo "[안내] Orca Settings -> Plugins에서 'Turn on plugins'를 켠 뒤 다시 실행하거나 아래 명령을 실행하세요:"
      echo "  \"$ORCA\" plugin system on"
    fi
    exit "$RC"
  fi

  if [ "$LAUNCH_TRIED" = "0" ] && [ "$RC" -ne 3 ] && printf '%s\n' "$OUTPUT" | grep -qiE 'not running|econnrefused|daemon|cannot connect|connection refused'; then
    LAUNCH_TRIED=1
    ORCA_APP=""
    ORCA_APP="$(find_orca_app "$ORCA" || true)"
    if [ -n "$ORCA_APP" ] && [ -t 0 ] && command -v open >/dev/null 2>&1; then
      echo ""
      printf 'Orca 앱이 실행 중이 아닌 것 같습니다. 지금 Orca를 실행한 뒤 다시 시도할까요? [Y/n]: '
      read -r ANS_OPEN
      case "$ANS_OPEN" in
        ""|y|Y|yes|YES)
          open "$ORCA_APP" >/dev/null 2>&1 || true
          sleep 3
          continue
          ;;
      esac
    fi
    echo ""
    echo "[안내] 먼저 Orca 데스크톱 앱을 실행한 상태에서 다시 설치해 주세요."
    exit "$RC"
  fi

  break
done

if [ "$RC" -eq 3 ]; then
  FP="$(extract_fingerprint "$OUTPUT")"
  if [ -t 0 ] && [ -n "$FP" ]; then
    echo ""
    printf '위 권한을 승인하고 설치를 완료할까요? [y/N]: '
    read -r ANS
    case "$ANS" in
      y|Y|yes|YES)
        echo ""
        RC2=0
        "$ORCA" plugin install "$TARGET" --approve "$FP" || RC2=$?
        if [ "$RC2" -eq 0 ]; then
          echo ""
          verify_registration
          echo "[완료] 권한 승인 및 설치가 완료되었습니다."
          exit 0
        fi
        exit "$RC2"
        ;;
      *)
        echo ""
        echo "[안내] 승인이 취소되었습니다. 나중에 아래 명령으로 직접 승인할 수 있습니다:"
        echo "  \"$ORCA\" plugin install \"$TARGET\" --approve \"$FP\""
        exit 3
        ;;
    esac
  fi

  echo ""
  echo "[안내] 위 출력에 표시된 --approve <fingerprint> 명령을 실행해 권한을 승인해 주세요."
  exit 3
fi

echo ""
echo "[오류] 설치 중 문제가 발생했습니다 (종료 코드: $RC)."
exit "$RC"
