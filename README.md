# 한글 뷰어·편집기 (`orca-hwp-viewer`)

[![Powered by rhwp](https://img.shields.io/badge/Powered%20by-rhwp%20v0.9.1-1f6feb)](https://github.com/edwardkim/rhwp)
![Built with Antigravity](https://img.shields.io/badge/Built%20with-Antigravity%20%28Google%20DeepMind%29-4285F4?logo=googlegemini&logoColor=white)

> Powered by [`rhwp`](https://github.com/edwardkim/rhwp) (`@rhwp/core`) by Edward Kim

Orca 데스크톱(`>=1.4.248`) 안에서 `.hwp`, `.hwpx`, `.hml` 한글 문서를 직접 열고 편집·내보내기할 수 있는 커스텀 에디터 연동 플러그인입니다.

이 저장소는 순수 Rust/WASM 한글 엔진인 Edward Kim의 [`edwardkim/rhwp`](https://github.com/edwardkim/rhwp) (`v0.9.1`) 위에 Orca 커스텀 에디터 UI, Canvas2D 뷰포트, macOS · Windows · Linux 로컬 폰트 연동을 얹은 래퍼(integration wrapper)입니다. 동봉된 WASM은 업스트림 `rhwp v0.9.1`의 원본 소스를 수정하지 않고 불필요한 `pdf-import` feature만 제외한 슬림 빌드와 단일 `gzip` 번들링을 적용해 전체 배포 크기를 약 **6.05 MiB**(WASM `4.81 MiB` gzipped)로 줄였습니다.

---

## 지원 환경 (macOS · Windows · Linux)

- **공통 필수**: Orca 데스크톱 `>=1.4.248` (`Cmd/Ctrl` 단축키, Canvas2D 렌더링, PDF 내보내기 모두 OS 공통 지원)

| 운영체제 | 로컬 한컴 폰트 동작 | 툴바 글꼴 드롭다운 & 보정 |
| :--- | :--- | :--- |
| **macOS** | 한컴오피스 앱 패키지(`/Applications/Hancom Office HWP.app/Contents/Resources/Hnc/Shared/TTF/{Install,Hwp,All}`) 내부 폰트를 워커가 청크 스트리밍으로 브라우저에 공급 *(미설치 시 시스템 명조·고딕 폴백)* | 한컴·사용자(`~/Library/Fonts`)·시스템(`/Library/Fonts`) 폰트 자동 목록화 및 구형 한컴 TTF `-145` 바운딩 박스 보정 |
| **Windows** | 한컴오피스·한컴 뷰어 설치 시 `C:\Windows\Fonts` 등에 등록된 한컴 폰트를 OS DirectWrite로 즉시 렌더링 | Windows 사용자(`%LOCALAPPDATA%\Microsoft\Windows\Fonts`)·시스템(`%SystemRoot%\Fonts`) 폰트 및 한컴 공유 폴더(`Hnc\...\Shared\TTF`)를 스캔해 툴바 목록에 자동 표시 *(IPC 불필요한 OS 폰트는 전송 생략)* |
| **Linux** | 시스템·사용자 폰트(`~/.local/share/fonts`, `~/.fonts`, `/usr/share/fonts`) 기반 렌더링 및 폴백 | 설치된 사용자/시스템 TTF·OTF 목록화 + `extraFontDirs` 추가 폴더 스트리밍 지원 |

---

## 주요 기능

### 열람 · 탐색
- **포맷 지원**: `.hwp` (HWP 5.x 및 3.x), `.hwpx`, `.hml` 열기 및 암호 보호 문서 비밀번호 해제, 배포용(읽기 전용) 문서 감지·변환
- **Canvas2D HiDPI 렌더링**: SVG DOM 노드 누적 대신 페이지당 `<canvas>` 1개로 렌더링(최대 3x HiDPI, 줌 변경 디바운스 재렌더, 8쪽 LRU 캐시 · 앞뒤 1쪽 프리페치 · 캐시 축출 시 비트맵 메모리 즉시 해제)
- **화면 제어**: 폭 맞춤 / 쪽 맞춤 / 40%~300% 확대·축소, 야간 읽기(다크 테마 종이 색상 반전), 개요·책갈피·페이지 썸네일/탐색 사이드바, `Cmd/Ctrl + 클릭` 외부 하이퍼링크 열기

### WYSIWYG 편집
- **문서 생성 · 입력**: 새 한글 문서(`.hwpx`) 생성, 클릭 캐럿 · 드래그 · `Shift` 범위 선택, 한국어 IME 조합 입력, `Cmd/Ctrl+S` 저장 및 외부 파일 변경 시 스크롤 보존 리로드
- **서식 · 표 · 검색**: 다중 문단 글자 서식(글꼴·크기·굵게·기울임·밑줄·취소선·글자색·음영색), 문단 정렬·줄간격·스타일 변경, 표 삽입 및 행/열 추가·삭제, WASM 스냅샷 기반 다단계 실행 취소/다시 실행, 본문·표 셀 전체 찾기 및 단일/전체 바꾸기

### 로컬 폰트 연동 & 보정
- **크로스플랫폼 스캔 & 선택적 스트리밍**: `trusted-worker`가 OS별(macOS · Windows · Linux) 한컴·사용자·시스템 폰트 및 추가 폰트 폴더(`extraFontDirs`)의 OpenType 메타데이터만 먼저 읽습니다. OS 시스템·사용자 폰트는 브라우저가 직접 사용하므로 IPC 전송을 생략하고, macOS 앱 번들 내 한컴 폰트 및 사용자 지정(`custom`) 폰트만 문서 열기 시 기본 굵기(Regular)부터 선택 스트리밍합니다. *(Bold 등 추가 굵기는 툴바 **B** 버튼 클릭 시 지연 로드)*
- **구형 한컴 TTF 바운딩 박스 보정**: `HBatang.TTF`, `HDotum.TTF` 등 구형 한컴 폰트 9종에 존재하는 조합형 한글 `glyf` 헤더 `-145` FUnit 오프셋 버그(macOS CoreText/Skia에서 `균`·`뚝`·`춤`·`술` 등의 윗부분이 잘리는 현상)를 브라우저 로드 직전 메모리상에서 자동 보정합니다(`editor/ttf-repair.ts`).

### 내보내기
- **PDF (`.pdf`)**: 외부 라이브러리 없이 오프스크린 Canvas2D(`2.0x`, 80쪽 초과 시 `1.5x`)로 각 페이지를 흰 배경에 평탄화해 JPEG 기반 PDF 1.4 바이너리로 저장합니다. *(텍스트 드래그·선택이 가능한 벡터 PDF가 필요하면 아래 HTML 내보내기 후 브라우저 인쇄 → PDF 저장을 사용하세요.)*
- **Markdown (`.md`)** / **일반 텍스트 (`.txt`)**
- **인쇄용 HTML (`.html`)** (페이지별 SVG ID 스코핑 포함)
- **현재 페이지 SVG (`.svg`)** / **HWPX 사본 (`.hwpx`)**

---

## 설치 및 실행 (Orca)

- **필수 환경**: Orca 데스크톱 `>=1.4.248`
- **선택 환경**: 한컴오피스 HWP 또는 한컴 뷰어 *(미설치 시에도 기본 한글/시스템 폰트로 정상 열람·편집 가능)*

### 방법 1. CLI 한 줄 설치 (가장 간단 — macOS · Windows 공통)

Orca 내장 터미널이나 시스템 터미널에서 아래 명령을 실행합니다.

```bash
orca plugin install Ssitgiminblue/orca-hwp-viewer
```

> macOS에서 `orca` 명령어가 `PATH`에 없다면 전체 경로로 실행하세요:
> ```bash
> /Applications/Orca.app/Contents/Resources/bin/orca plugin install Ssitgiminblue/orca-hwp-viewer
> ```

### 방법 2. 설치 스크립트 실행 (ZIP 압축 해제 또는 클론 폴더)

배포용 ZIP 압축을 해제하거나 저장소를 내려받은 뒤 OS에 맞는 스크립트를 실행합니다.

- **macOS / Linux** (터미널에서 실행):
  ```bash
  ./install.sh
  # 또는: bash install.sh
  ```
- **Windows** (탐색기에서 `install.bat` 더블클릭 또는 명령 프롬프트/PowerShell에서 실행):
  ```bat
  install.bat
  ```

> 스크립트가 `orca` CLI를 자동 탐지해 설치를 진행하며, 최초 실행 시 `trusted-worker` / `settings:own` 권한 승인이 필요하면 권한 내역을 출력한 뒤 `y` 입력 시 승인을 완료합니다. *(원격 저장소 기준으로 설치하려면 `--github` 인자를 붙여 실행하세요.)*

### 방법 3. 개발 모드로 불러오기

```bash
git clone https://github.com/Ssitgiminblue/orca-hwp-viewer.git
cd orca-hwp-viewer
orca plugin dev load .
```

> 코드 수정 후에는 `orca plugin dev reload .`로 바로 다시 불러올 수 있습니다.

---

## 플러그인 설정 (`orca-plugin.json`)

| 설정 키 | 기본값 | 설명 |
| :--- | :--- | :--- |
| `defaultZoom` | `"fit-width"` | 문서를 열 때 처음 적용할 화면 배율 (`fit-width`, `fit-page`, `100`, `125`, `150`) |
| `darkPaperInDarkMode` | `false` | Orca가 다크 테마일 때 문서 배경과 글자 색상을 야간 읽기 모드로 반전 |
| `extraFontDirs` | `""` | 한컴오피스 기본 경로 외에 추가로 스캔할 폰트 폴더 경로 (쉼표 구분) |

---

## 디렉토리 구조

```text
hwp-viewer/
├── orca-plugin.json          # Orca 플러그인 매니페스트 (trusted-worker, customEditors, newFiles)
├── LICENSE                   # 플러그인 MIT 라이선스
├── install.sh                # macOS / Linux용 원클릭 설치 스크립트
├── install.bat               # Windows용 원클릭 설치 스크립트
├── images/icon.png           # 플러그인 · 에디터 아이콘
├── shared/
│   └── protocol.ts           # 에디터 <-> 워커 RPC 요청/응답 타입
├── worker/
│   ├── index.ts              # fonts.catalog / fonts.readChunk 핸들러 (650 KB 청크 스트리밍)
│   ├── font-scanner.ts       # macOS · Windows · Linux 한컴·시스템·사용자 폰트 디렉토리 스캔 및 우선순위 중복 제거
│   ├── ttf-parser.ts         # OpenType name · OS/2 테이블 부분 파서
│   └── fonts.test.ts         # 워커 · 크로스플랫폼 폰트 스캐너 테스트
├── editor/
│   ├── index.html / styles.css / main.ts / types.ts / utils.ts
│   ├── toolbar.ts / search-bar.ts / export-menu.ts
│   ├── engine.ts             # gzip WASM 해제 초기화, Canvas measureTextWidth 심, 문서 열기/저장
│   ├── renderer.ts           # Canvas2D 뷰포트 · HiDPI 줌 · 8쪽 LRU 캐시 · 하이퍼링크 hitTest
│   ├── editor-controller.ts  # 커서 · 선택 · 키보드/클립보드 · 본문/표 편집 제어
│   ├── cursor-utils.ts / doc-ops.ts / ime-handler.ts # 커서 유틸 · WASM 편집 어댑터 · 한국어 IME
│   ├── history.ts            # WASM 네이티브 스냅샷 Undo/Redo (타이핑 코얼레싱)
│   ├── outline.ts            # 개요 · 책갈피 · 페이지 탐색 사이드바
│   ├── search.ts             # 본문 · 표 셀 전수 검색 및 치환
│   ├── font-loader.ts        # OS 폰트 스킵 · 기본 굵기 우선 로드 · Bold 지연 로드
│   ├── ttf-repair.ts         # 구형 한컴 TTF 조합형 glyf 바운딩 박스 · 체크섬 보정
│   ├── pdf-export.ts         # 오프스크린 Canvas2D -> 무의존성 PDF 1.4 작성기
│   ├── exporter.ts           # Markdown · 평문 · 인쇄용 HTML · SVG 내보내기
│   ├── sanitize.ts           # SVG/URI 새니타이저 및 페이지별 ID 스코핑
│   ├── document-bridge.ts    # orca.document.session 바이너리 동기화 브릿지
│   ├── *.test.ts             # 에디터 단위 · 왕복 회귀 테스트
│   └── vendor/rhwp/          # 슬림 빌드된 @rhwp/core JS/d.ts 및 rhwp_bg.wasm.gz.bin
└── scripts/
    ├── vendor-utils.mjs      # WASM gzip 압축 · 파트 분할 · 매니페스트/안전성 검증 공용 유틸
    ├── build-vendor-slim.mjs # rhwp v0.9.1 (pdf-import 제외) 커스텀 Rust WASM 슬림 빌드 스크립트
    └── sync-vendor.mjs       # npm @rhwp/core 표준 배포본 gzip 동기화 스크립트
```

---

## 개발 · 테스트 · WASM 빌드

### 검증 및 테스트

```bash
orca plugin validate .
orca plugin check .
orca plugin test .
```

### `rhwp` 슬림 WASM 재빌드 (`pdf-import` 제외)

`rustup`(`wasm32-unknown-unknown` 타깃)과 `binaryen`(`wasm-opt`)이 설치되어 있으면 아래 스크립트로 `rhwp v0.9.1` 소스를 받아 `console_error_panic_hook,wasm-api` feature만으로 다시 빌드·압축할 수 있습니다.

```bash
node scripts/build-vendor-slim.mjs
```

npm에 배포된 표준 `@rhwp/core` 바이너리를 그대로 받아 gzip 압축만 적용하려면 대신 아래 명령을 실행합니다.

```bash
node scripts/sync-vendor.mjs
```

---

## 감사의 말 (Credits)

이 프로젝트의 모든 한글 문서 처리 핵심 기능은 **[Edward Kim](https://github.com/edwardkim)** 님의 **[`edwardkim/rhwp`](https://github.com/edwardkim/rhwp)** (`@rhwp/core v0.9.1`, MIT License) 프로젝트에 기반합니다.

- **`rhwp` (`@rhwp/core`) 제공 범위**: 순수 Rust/WASM 기반 `.hwp` (5.x/3.x)·`.hwpx`·`.hml` 파싱, 레이아웃/페이지네이션 엔진, SVG 렌더링, 본문·표 편집 모델, 스냅샷 Undo/Redo, HWP/HWPX 직렬화 및 호환성 어댑터
- **`orca-hwp-viewer` 추가 구현**: Orca 커스텀 에디터 브릿지(`orca.document.session`), Canvas2D HiDPI 뷰포트 및 페이지 LRU 캐시, macOS · Windows · Linux 로컬 폰트 스캔 및 스트리밍 워커(`trusted-worker`), 구형 한컴 TTF 조합형 `glyf` 바운딩 박스 보정, 무의존성 PDF 1.4 내보내기, 에디터 UI 및 원클릭 설치 스크립트
- **AI 공동 개발 (Collaborator)**: **Antigravity (Google DeepMind)** — 아키텍처 설계, UI·에디터·TTF 보정 구현, WASM 슬림 빌드 및 크로스플랫폼 패키징 협업

---

## 라이선스

플러그인 코드는 [`LICENSE`](LICENSE)(MIT License)를 따릅니다. 동봉된 `@rhwp/core` 및 서드파티 크레이트 라이선스 고지는 [`editor/vendor/rhwp/LICENSE`](editor/vendor/rhwp/LICENSE)와 [`editor/vendor/rhwp/THIRD_PARTY_LICENSES.md`](editor/vendor/rhwp/THIRD_PARTY_LICENSES.md)를 참고하세요.
