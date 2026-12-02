# aside-kit

[English README](./README.en.md) · [소개 페이지 (shinnamuext.com/aside-kit)](https://shinnamuext.com/aside-kit/)

![aside-kit hero](./assets/github-hero.png)

`aside-kit`는 Aside Browser 중심의 로컬 작업 환경을 위한 무의존성 오픈 부품 묶음입니다. 외부 npm 패키지 없이 Node.js 20 이상과 bash만 사용합니다.

이 저장소는 Aside 팀이 만들거나 지원하는 공식 패키지가 아닌, 비공식 커뮤니티 키트입니다. Aside 팀과 제휴하거나 보증 관계에 있지 않습니다.

Aside 이름과 마크는 각 권리자의 소유입니다. MIT 라이선스는 이 저장소의 코드와 문서에만 적용됩니다.

밖에 내놓는 제품 이름은 `aside-kit` 하나입니다. `order/`, `pulse/`, `panel/`은 그 안의 세 축입니다.

## 왜 만들었나

도구는 인간의 확장이고, 졸업할 수 있는 커리큘럼입니다. `aside-kit`은 기술 스펙에서 출발하지 않았습니다. 컴퓨터공학 전공이 아닌 디자이너-엔지니어가 Aside를 매일 쓰며 겪은 결핍에서 출발했습니다. 에이전트가 지금 어떤 상태인지 눈에 보이지 않았고, 밖에 있을 때는 맥을 열 수 없었습니다.

그래서 공식 기능을 기다리는 대신 우회하는 도구를 만들었습니다. 브라우저 확장은 상태를 도구 막대의 점으로 드러내고, Slack은 손에 쥐고 지휘하는 화면이 됩니다. 이 부품들은 감춰진 시스템 구조를 사람이 읽을 수 있게 보여 줍니다. 구조가 손에 익으면 부품을 떼어 내고 다음으로 넘어가도 됩니다.

## 세 축: order, pulse, panel

| 축 | 경계 (무엇을 맡나) | 안에 든 것 |
|---|---|---|
| `order/` | 규칙의 단일 원천: 지시문, 편집 규칙, 실행되는 출력 계약, 선례 | `rules.md`, `output.md`(영·한), `output.mjs`, `output-cases.json`, `precedents/` |
| `pulse/` | 보이지 않는 로컬 배선: 1비트 계약, 데몬, Native Messaging 호스트, 설치기 | `contract.mjs`와 `contract/`, `daemon/`, `host.mjs`, `install.sh` |
| `panel/` | 사람이 보는 모든 표면 | `extension/`(브라우저 도구 막대와 팝업), `slack/`(4앱 Slack 관제실) |

3가지 역할 모델은 그대로입니다. Browser(바깥 원)는 사람과 에이전트가 함께 쓰는 하네스이고 `panel/extension/`과 `pulse/`가 Awake 상태와 실행 여부를 1비트 점으로 표시합니다. Routines(기울어진 타원)는 시간축을 따라 혼자 도는 반복 궤도이고 `panel/slack/`의 `/routines`로 상태를 읽습니다. Agent(가운데 별)는 사람과 직접 주고받는 판단과 대화이고 `panel/slack/`이 번호 선택지 자동 버튼·긴 답글 스레드 분리·스트리밍을 연결합니다.

각 축은 독립적으로 사용할 수 있습니다. `panel/slack/`은 OS를 가리지 않는 Slack 관제실 부품이고, `pulse/`와 `panel/extension/`은 macOS와 Aside Browser에서만 동작하는 로컬 상태 부품입니다.

## 선택적 노출: 편집 가이드로서의 라이브러리

`aside-kit`은 스크립트 묶음이 아니라, 좁게 고른 부품만 밖에 내놓는 무의존성 ESM 라이브러리입니다. `libghostty`나 Apple의 선별된 API처럼 안에 있는 파일을 전부 공개하지 않고, 다듬은 작은 이름 20개만 약속합니다. 이 좁은 `"exports"` 지도가 편집 가이드입니다. 출력 길이, 머리말, 선택지 버튼, 소유자 검사 같은 규칙이 문서에만 있지 않고 실행되는 함수로 들어 있습니다. 나중에 여는 것은 공짜이고 닫는 것은 깨는 변경이므로, 처음에는 좁게 엽니다.

### 공개 exports 지도

하위 경로 6개와 `package.json`뿐입니다. 이름 하나를 여는 일은 `tests/public-api.test.mjs`의 이름 스냅샷을 고쳐야 하는, 리뷰되는 변경입니다.

| 하위 경로 | 파일 | 내놓는 이름 |
|---|---|---|
| `aside-kit/order/output` | `order/output.mjs` | `composeMessage`, `validateOutput`, `parseHeader`, `formatHeader`, `isComposedMessage`, `OUTPUT_LIMITS` |
| `aside-kit/pulse/contract` | `pulse/contract.mjs` | `validateSignal`, `validateSnapshot`, `isStale`, `PULSE_CONTRACT` |
| `aside-kit/panel/slack/render` | `panel/slack/render.mjs` | `renderMessage`, `renderClosed` |
| `aside-kit/panel/slack/gate` | `panel/slack/gate.mjs` | `createGate`, `verifyTrace`, `isValidResponseUrl`, `HaltedError` |
| `aside-kit/panel/slack/stream` | `panel/slack/stream.mjs` | `streamReply`, `streamPlan`, `setAgentStatus` |
| `aside-kit/panel/slack/cards` | `panel/slack/cards.mjs` | `createCards` |
| `aside-kit/package.json` | `package.json` | 메타데이터 |

`exports`는 **패키지 이름으로 가져올 때만** 내부 파일을 막습니다. `aside-kit/panel/slack/receiver.mjs` 같은 경로는 `ERR_PACKAGE_PATH_NOT_EXPORTED`로 실패하지만, 저장소를 내려받아 상대 경로로 깊이 가져오는 것까지 막지는 못합니다. 이 패키지는 `private`이라 npm 레지스트리에 올리지 않고, 저장소 안에서는 패키지 자기 참조로, 다른 프로젝트에서는 git 의존성이나 복사로 같은 이름을 씁니다.

### 열지 않은 것과 그 이유

열지 않은 것이 편집 지침입니다. 선례는 `order/precedents/`에 있습니다.

| 열지 않은 것 | 이유 |
|---|---|
| 날 `api()`, `GET_METHODS`, `buildApiRequest` | 편집 규칙을 우회하는 길이 됩니다. Slack으로 가는 공개 경로는 `composeMessage`, `renderMessage` 하나뿐입니다. |
| 여러 번 쓰는 버튼 | 동의는 일회용입니다. 버튼은 `createGate().ask()`가 만든 요청 하나에 묶이고, 한 번 쓰이면 `replayed`로 거절됩니다. |
| `ALLOW_ANY_USER`, `allowAnyUser`, `isOwner`, `ownerId` | 라이브러리는 환경을 읽지 않습니다. `createGate({ ownerId })`는 인자로 받은 소유자만 통과시킵니다. 환경 변수는 CLI와 수신기 경계의 일이고 실험 전용입니다. |
| 상태 폴더 경로(`resolveStateDir`) | 경로는 참조 구현의 사정이지 계약이 아닙니다. `stateDir`은 `createGate`에 인자로 넘깁니다. |
| `MiniWebSocket`, `inspectFrameHeader`, 수신기 전체 | 이름을 열어도 수신기를 시작할 진입점이 없었습니다. 진입점이 생기면 그때 엽니다. 수신기는 `node panel/slack/receiver.mjs`로 실행합니다. |
| `loadContracts`, 열거 상수 | 로컬 DB 경로와 포트는 참조 데몬의 사정입니다. 계약은 얼린 `PULSE_CONTRACT` 하나로 내놓습니다. |
| `THREAD_MARKER`, `parseClosing`, `splitThread`, `extractChoices` | 스레드 분리와 선택지 추출은 `validateOutput`의 반환값(`root`, `replies`, `header`, `closing`, `choices`) 하나로 읽습니다. |
| `autoSplit`, `rootMax` | 450자를 넘으면 실패하고 사람이 `===THREAD===`로 나눕니다. 대신 잘라 주는 기능과 환경 변수로 푸는 한도는 편집 지침과 모순입니다. |
| `streamStructuredChunks`, `taskUpdateChunk`, `feedbackButtonsBlock`, `buildTableBlock`, `buildLayoutBlock`, `createRegistry` | 생 청크 스트리밍과 카드 내부 부품은 열지 않습니다. 계획 스트리밍은 게이트와 작성된 메시지를 요구하는 `streamPlan` 하나로 갑니다. |
| `createKillSwitch`, `bindKillSwitch`, `createTraceSink`, `TRACE_GENESIS`, `boundUntrusted` | 멈춤, 기록, 일회용 검사는 `createGate` 한 문 뒤에 있습니다. 멈춤을 푸는 한 줄(`bindKillSwitch`)은 공개할 수 없습니다. |

### 30초 소비자 확인

`examples/minimal-bot.mjs`는 공개 하위 경로 3개만 import하는 25줄 이하 예제입니다. 네트워크와 토큰 없이 실행됩니다.

```bash
node examples/minimal-bot.mjs
```

`createGate`로 문을 열고, `composeMessage`로 규칙에 맞는 글을 만들고, `renderMessage`로 버튼을 달고, `gate.admit`이 소유자 클릭을 받아들이고, 같은 클릭의 재사용과 소유자 아닌 사람의 클릭을 거절하고, `gate.halt` 뒤의 클릭을 막고, 기록이 온전함을 확인합니다.

```text
owner click: true
same click again: replayed
someone else: not_owner
after halt: halted
trace intact: true
```

### gate: 여러 에이전트를 위한 안전 부품, 그리고 정직한 범위

`createGate({ ownerId, stateDir })` 하나가 네 가지를 고정된 순서(소유자, 멈춤, 일회용 선점과 만료, 기록)로 묶습니다. 아래는 코드가 실제로 하는 일과 하지 않는 일입니다.

- **소유자 검사는 fail-closed입니다.** `ownerId`가 없으면 `createGate`가 던집니다. 소유자가 아닌 사람의 클릭은 `not_owner`로 거절되고 기록됩니다.
- **일회용 동의는 누르는 시점에 강제됩니다.** 클릭과 글 답장은 같은 선점(`posts/<id>.json`을 `posts/done/`으로 `renameSync`)을 거칩니다. 이 이름 바꾸기는 원자적이라, 클릭과 답장이 겹쳐도 하나만 통과하고 다른 하나는 `replayed`로 거절됩니다. 열린 기록이 없는 클릭(이미 쓰였거나 처음부터 없음)은 `replayed` 또는 `unknown`으로 거절되고 기록됩니다. 기록은 24시간 뒤 `expired`가 됩니다. 순서는 선점, 기록, 전달, 화면 갱신입니다.
- **글 답장으로 버튼을 거두는 범위는 DM입니다.** manifest가 `message.im`만 구독하므로, 채널에 올린 버튼 글에 글로 답해도 버튼이 자동으로 거두어지지 않습니다(클릭은 여전히 일회용입니다). 채널 글까지 넓히려면 `message.channels` 구독을 직접 추가해야 합니다. 버튼 글이 스레드 답글이어도, 같은 스레드의 열린 요청은 찾아서 거둡니다.
- **기록은 제자리 수정을 스스로 잡습니다.** `createGate`가 `<stateDir>/trace.jsonl`에 SHA-256 해시 사슬로 이어진 JSONL을 씁니다. 항목을 고치거나 지우거나 순서를 바꾸면 `verifyTrace`가 그 위치를 알려 주고, 해시가 덮지 않는 필드가 붙어도 거부합니다. 여러 프로세스가 같은 파일에 써도 잠금과 디스크 재독으로 사슬이 갈라지지 않고, 쓰다 죽어 마지막 줄만 깨졌다면 조각을 `trace.torn-<시각>`으로 옮기고 `trace.recovered`를 남긴 뒤 계속합니다. Slack 봇, 사용자, 앱 수준 토큰과 `hooks.slack.com/actions|commands/` 경로는 해시 전에 가려지고, 훅 결과에는 본문 대신 `sha256`만 남깁니다.
- **그러나 로컬 기록만으로는 잘라내기와 전체 재작성을 잡지 못합니다.** 상태 폴더에 쓸 수 있는 쪽(같은 사용자로 도는 에이전트)은 해시를 처음부터 다시 계산할 수 있습니다. 이를 잡으려면 파일 밖에 둔 anchor와 대조해야 합니다. 수신기가 버튼을 닫을 때 Slack의 맥락 줄에 머리 해시 앞 12자를 붙입니다(`Selected "..." at 14:02 · trace 3fa9c1d2e4b7`). 그 12자를 `gate.verify({ anchor })`나 `verifyTrace(lines, { anchor })`에 넘기면, 그 항목이 사슬에 아직 있는지 확인합니다. 같은 사용자 권한 아래에서 로컬 기록만으로 변조 불가를 만들 수는 없습니다.
- **Stop 버튼은 부분이 아니라 전체를 멈춥니다.** `gate.halt`는 `<stateDir>/halted.json`(`{ reason, channel, thread, at }`)을 동기로 쓰고, `AbortSignal`을 중단하고, `onHalt`를 부르고, 그다음 기록합니다(기록이 실패해도 멈춤은 막히지 않습니다). 수신기는 재시작해도 멈춘 채로 뜨고, `panel/slack/cli/slack.mjs`의 `post`와 `edit`, `stream` CLI는 이 파일이 있으면 종료 코드 3으로 끝납니다. 선택 설정 `ON_HALT_CMD`는 `ON_ACTION_CMD`와 같은 모양의 훅으로 에이전트 런타임에 정지를 전달합니다. 재개는 소유자가 `node panel/slack/receiver.mjs resume`을 실행하고 수신기를 다시 시작하는 명시적 행동이고, 기록에 남습니다. 범위는 전역입니다(어느 스레드의 Stop이든 모두 멈춥니다). 같은 사용자 권한이면 파일을 지울 수도 있으므로, 이것은 사고를 막는 안전장치이지 적대적 에이전트를 막는 경계가 아닙니다.
- **훅 자식 프로세스는 `SLACK_APP_TOKEN`을 물려받지 않습니다.** 봇 토큰만 남습니다.

## 패키지

| 패키지 | 지원 환경 | 하는 일 | 문서 |
|---|---|---|---|
| [`panel/slack/`](./panel/slack/) | macOS, Linux, Windows (WSL / Git Bash) | 4개 Slack 앱 매니페스트와 아이콘, 출력 규격 집행 CLI, 번호 선택지 자동 버튼, Socket Mode 수신기, 스트리밍 응답, `/routines` 카드 | [`panel/slack/README.md`](./panel/slack/README.md) |
| [`pulse/`](./pulse/) + [`panel/extension/`](./panel/extension/) | macOS + Aside Browser 전용 | 브라우저 도구 막대 상태 점, Awake/Sleep 토글, loopback 데몬과 Native Messaging 호스트 | [`pulse/README.md`](./pulse/README.md) |

## 1분 검증을 먼저 해 주세요

Slack 토큰을 만들거나 launchd를 설치하기 전에, 네트워크와 시스템 설정을 바꾸지 않는 검증부터 실행해 주세요.

```bash
npm test
npm run check:privacy
npm run check:syntax
# macOS only:
pulse/install.sh --ext-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --dry-run
```

- `npm test`는 출력 규칙(`test:order`), Pulse 데몬과 확장 구조(`test:pulse`), Slack payload 생성과 소유자 검사와 카드(`test:panel`)를 검사합니다. 공개 API(경로별 이름 스냅샷 20개, 비공개 경로 차단, 일회용 선점, 영속 멈춤, hash 사슬)와 `examples/minimal-bot.mjs` 실행, CLI와 라이브러리가 `order/output-cases.json`의 같은 사례에 동의하는지 보는 검사도 함께 합니다(`test:public`).
- `--dry-run`은 Native Messaging host manifest와 launchd plist를 실제로 쓰지 않고 생성될 내용만 출력합니다.
- 외부 npm dependency가 없으므로 `npm install` 없이 바로 실행할 수 있습니다.

## 빠른 시작

### Slack 관제실: `panel/slack/`

1. 먼저 `npm run test:panel`로 로컬 검증을 실행합니다.
2. Slack 앱 관리 페이지에서 `panel/slack/apps/`의 manifest(`agent.yaml` 등 4개 중 필요한 것)로 앱을 만듭니다.
3. 워크스페이스에 설치한 뒤 Bot User OAuth Token과 `connections:write` 권한의 App-Level Token을 발급받습니다.
4. `panel/slack/.env.example`을 `panel/slack/.env`로 복사해 값을 채우고 수신기를 실행합니다.

```bash
cd panel/slack
cp .env.example .env
set -a; . ./.env; set +a
node receiver.mjs
```

자세한 내용은 [`panel/slack/README.md`](./panel/slack/README.md)와 [`panel/slack/README.en.md`](./panel/slack/README.en.md)를 참고해 주세요.

### Aside 상태 표시: `pulse/`와 `panel/extension/`

![aside-kit pulse demo](./assets/pulse-demo.gif)

1. 먼저 `npm run test:pulse`와 install dry-run을 실행합니다.
2. Aside Browser 확장 관리 페이지에서 개발자 모드를 켜고 `panel/extension/`을 압축해제된 확장으로 로드합니다.
3. 생성된 32자리 확장 ID로 Native Messaging 호스트를 등록합니다.
4. 로컬 데몬을 실행합니다.

```bash
cd pulse
./install.sh --ext-id <32자리_확장_ID>
node daemon/server.mjs
```

자세한 내용과 로컬 DB 읽기에 대한 주의사항은 [`pulse/README.md`](./pulse/README.md)와 [`pulse/README.en.md`](./pulse/README.en.md)를 참고해 주세요.

## 로드맵

- v2.0에서 세 축(`order/`, `pulse/`, `panel/`)으로 다시 정리하고, Python을 없애 `order/output.mjs`를 유일한 규칙 원천으로 만들고, 카드를 항상 켜진 내장 부품(`createCards`)으로 바꾸고, 공개 이름을 20개로 다시 찍었습니다.
- Letta bridge를 별도 실험 기능으로 연결하는 방안을 검토합니다.

## 라이선스

[MIT](./LICENSE)
