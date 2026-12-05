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
    "/Applications/Orca.app/Contents/Resources/bin/orca" \
    "$HOME/Applications/Orca.app/Contents/Resources/bin/orca"
  do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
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
OUTPUT="$("$ORCA" plugin install "$TARGET" 2>&1)" || RC=$?
printf '%s\n' "$OUTPUT"

if [ "$RC" -eq 0 ]; then
  echo ""
  echo "[완료] 설치되었습니다. 이제 Orca에서 .hwp / .hwpx / .hml 파일을 열 수 있습니다."
  exit 0
fi

if [ "$RC" -eq 3 ]; then
  FP="$(printf '%s\n' "$OUTPUT" | sed -nE 's/.*--approve[[:space:]]+([A-Za-z0-9_+=/.-]+).*/\1/p' | head -n 1)"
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
