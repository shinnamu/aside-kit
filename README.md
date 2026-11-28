# aside-kit

[English README](./README.en.md) · [소개 페이지 (shinnamuext.com/aside-kit)](https://shinnamuext.com/aside-kit/)

![aside-kit hero](./assets/github-hero.png)

`aside-kit`는 Aside Browser 중심의 로컬 작업 환경을 위한 무의존성 오픈 부품 묶음입니다. 외부 npm 패키지 없이 Node.js 18 이상, bash, python3만 사용합니다.

이 저장소는 Aside 팀이 만들거나 지원하는 공식 패키지가 아닌, 비공식 커뮤니티 키트입니다. Aside 팀과 제휴하거나 보증 관계에 있지 않습니다.

Aside 이름과 마크는 각 권리자의 소유입니다. MIT 라이선스는 이 저장소의 코드와 문서에만 적용됩니다.

밖에 내놓는 제품 이름은 `aside-kit` 하나입니다. `slack/`(in-slack)과 `pulse/`(Pulse)는 그 안의 내부 부품입니다.

## 왜 만들었나

도구는 인간의 확장이고, 졸업할 수 있는 커리큘럼입니다. `aside-kit`은 기술 스펙에서 출발하지 않았습니다. 컴퓨터공학 전공이 아닌 디자이너-엔지니어가 Aside를 매일 쓰며 겪은 결핍에서 출발했습니다. 에이전트가 지금 어떤 상태인지 눈에 보이지 않았고, 밖에 있을 때는 맥을 열 수 없었습니다.

그래서 공식 기능을 기다리는 대신 우회하는 도구를 만들었습니다. 브라우저 확장은 상태를 도구 막대의 점으로 드러내고, Slack은 손에 쥐고 지휘하는 화면이 됩니다. 이 부품들은 감춰진 시스템 구조를 사람이 읽을 수 있게 보여 줍니다. 구조가 손에 익으면 부품을 떼어 내고 다음으로 넘어가도 됩니다.

## 3가지 역할 모델

| 역할 | 도형 | 경계 (무엇을 맡나) | 이 저장소의 부품 |
|---|---|---|---|
| Browser | 바깥 원 | 사람과 에이전트가 함께 쓰는 하네스(맥 깨어 있음·실행 바닥 환경) | `pulse/`가 Awake 상태와 실행 여부를 1비트 점으로 표시 |
| Routines | 기울어진 타원 | 시간축을 따라 혼자 도는 반복 궤도(예약 일정과 주기 보고) | `pulse/`에서 다음 실행 시각 확인, `slack/`에서 주기 보고 수신 |
| Agent | 가운데 별 | 사람과 직접 주고받는 판단과 대화 | `slack/`이 번호 선택지 자동 버튼·긴 답글 스레드 분리·스트리밍 연결 |

두 부품은 독립적으로 사용할 수 있습니다. `slack/`는 OS를 가리지 않는 Slack 관제실 부품이고, `pulse/`는 macOS와 Aside Browser에서만 동작하는 로컬 상태 부품입니다.

## 패키지

| 패키지 | 지원 환경 | 하는 일 | 문서 |
|---|---|---|---|
| [`slack/`](./slack/) | macOS, Linux, Windows (WSL / Git Bash) | Slack 앱 매니페스트, 출력 규격, 번호 선택지 자동 버튼, Socket Mode 수신기, 스트리밍 응답, 실험용 Feature Lab | [`slack/README.md`](./slack/README.md) |
| [`pulse/`](./pulse/) | macOS + Aside Browser 전용 | 브라우저 도구 막대 상태 점, Awake/Sleep 토글, 로컬 Aside 루틴 목록, loopback 데몬과 Native Messaging 호스트 | [`pulse/README.md`](./pulse/README.md) |

## 1분 검증을 먼저 해 주세요

Slack 토큰을 만들거나 launchd를 설치하기 전에, 네트워크와 시스템 설정을 바꾸지 않는 검증부터 실행해 주세요.

```bash
npm test
npm run check:privacy
npm run check:syntax
# macOS only:
pulse/install.sh --ext-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --dry-run
```

- `npm test`는 Slack payload 생성, 소유자 검사, Feature Lab, Pulse 데몬, 확장 구조, Native Messaging 프레이밍을 검사합니다.
- `--dry-run`은 Native Messaging host manifest와 launchd plist를 실제로 쓰지 않고 생성될 내용만 출력합니다.
- 외부 npm dependency가 없으므로 `npm install` 없이 바로 실행할 수 있습니다.

## 빠른 시작

### Slack 관제실: `slack/`

1. 먼저 `node --test slack/tests/*.test.mjs slack/test.mjs`로 로컬 검증을 실행합니다.
2. Slack 앱 관리 페이지에서 manifest로 앱을 만들고 `slack/slack-app-manifest.yaml`을 사용합니다.
3. 워크스페이스에 설치한 뒤 Bot User OAuth Token과 `connections:write` 권한의 App-Level Token을 발급받습니다.
4. `slack/.env.example`을 `slack/.env`로 복사해 값을 채우고 수신기를 실행합니다.

```bash
cd slack
cp .env.example .env
set -a; . ./.env; set +a
node lib/slack-buttons.mjs
```

자세한 내용은 [`slack/README.md`](./slack/README.md)와 [`slack/README.en.md`](./slack/README.en.md)를 참고해 주세요.

### Aside 상태 표시: `pulse/`

![aside-kit pulse demo](./assets/pulse-demo.gif)

1. 먼저 `node pulse/test.mjs`와 install dry-run을 실행합니다.
2. Aside Browser 확장 관리 페이지에서 개발자 모드를 켜고 `pulse/extension/`을 압축해제된 확장으로 로드합니다.
3. 생성된 32자리 확장 ID로 Native Messaging 호스트를 등록합니다.
4. 로컬 데몬을 실행합니다.

```bash
cd pulse
./install.sh --ext-id <32자리_확장_ID>
node daemon/server.mjs
```

자세한 내용과 로컬 DB 읽기에 대한 주의사항은 [`pulse/README.md`](./pulse/README.md)와 [`pulse/README.en.md`](./pulse/README.en.md)를 참고해 주세요.

## Roadmap (v1.1)

- 실제 Slack 워크스페이스 검증을 마친 뒤 실험용 Lab plugin 01, 04, 05를 다시 공개합니다.
- Letta bridge를 별도 실험 기능으로 연결하는 방안을 검토합니다.
- 현재 v1은 `02-streaming-plan`, `03-block-kit-demo`, `06-slash-commands` 세 가지 Lab plugin만 포함합니다.

## 라이선스

[MIT](./LICENSE)
