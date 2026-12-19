# aside-kit

[English README](./README.md) · [소개 페이지 (shinnamuext.com/aside-kit)](https://shinnamuext.com/aside-kit/)

`aside-kit`은 제가 Aside Browser와 함께 쓰는 부품을 모은 저장소입니다.

Node.js 20 이상과 Bash로 실행합니다. 외부 npm 패키지는 필요 없습니다. [Slack 없이 예제 실행하기](#로컬-예제) · [Slack 설정하기](./panel/slack/README.md)

## 왜 만들었나

맥 앞을 떠나면 두 가지가 궁금했습니다. 어떤 일이 제 결정을 기다리고 있을까? 정해둔 일은 제때 실행됐을까?

지금은 Slack에서 **Agents** 결재함을 열어 누가 어떤 결정을 기다리는지 봅니다. **Routines**에서는 정해둔 일이 언제 실행됐는지 봅니다.

도구는 인간의 확장이고, 졸업할 수 있는 커리큘럼입니다. 구조가 손에 익으면 부품을 하나씩 떼어내도 됩니다.

맥 앞을 떠나기 전에는 브라우저 도구 막대의 점 하나를 봤습니다. 맥이 잠들지 않게 설정돼 있는지, 인터넷에 연결돼 있는지 그 점의 색으로 알 수 있었습니다. 그 일을 별도의 macOS 앱에 맡기면서 이 키트에서 부품 두 개가 빠졌습니다. `pulse/`와 `panel/extension/`입니다.

Aside 팀과 제휴하지 않은 비공식 프로젝트입니다. MIT 라이선스는 코드와 문서에만 적용됩니다. Aside 이름과 표장의 권리는 각 소유자에게 있습니다.

## Slack 앱 구성과 아이콘

결재함만 필요하면 Agents를, 정기 작업을 확인하려면 Routines를 설치하세요. Agent와 Browser는 개별 메시지(DM)용 앱입니다. 아래 설정 파일에서 각 앱의 권한을 확인할 수 있습니다.

| 아이콘 | 앱 | Manifest | 역할 |
|---|---|---|---|
| <img src="./panel/slack/apps/agents.svg" width="28" height="28" alt="Agents 아이콘"> | **Agents** | [`agents.yaml`](./panel/slack/apps/agents.yaml) | 다른 에이전트가 보낸 요청에 실행 또는 보류로 답합니다. |
| <img src="./panel/slack/apps/routines.svg" width="28" height="28" alt="Routines 아이콘"> | **Routines** | [`routines.yaml`](./panel/slack/apps/routines.yaml) | 앱 홈과 `/routines`에서 일정과 실행 기록을 확인합니다. |
| <img src="./panel/slack/apps/agent.svg" width="28" height="28" alt="Agent 아이콘"> | **Agent** | [`agent.yaml`](./panel/slack/apps/agent.yaml) | DM으로 일반 작업을 맡깁니다. |
| <img src="./panel/slack/apps/browser.svg" width="28" height="28" alt="Browser 아이콘"> | **Browser** | [`browser.yaml`](./panel/slack/apps/browser.yaml) | DM으로 링크나 탭, 화면 캡처를 요청합니다. |

## 세 축: order, panel, magpie

| 축 | 경계 (무엇을 맡나) | 구성 파일 |
|---|---|---|
| `order/` | 규칙의 단일 원천: 지시문, 편집 규칙, 실행되는 출력 계약, 선례 | `rules.md`, `output.md`(영·한), `output.mjs`, `output-cases.json`, `precedents/` |
| `panel/` | 사람이 보는 Slack 관제실(`panel/slack/`) | `apps/`(4개 Slack 앱 매니페스트·SVG 아이콘: `agent`, `agents`, `browser`, `routines`), `agents.mjs`, `cli/`, `receiver.mjs`, `render.mjs`, `gate.mjs`, `stream.mjs`, `cards/` |
| `magpie/` | 옵션 주입형 Magpie 게이트웨이 훅·미들웨어 | `tool-guard.middleware.js`, `skill-read-gate.middleware.js`, `entry-slack-thread/`, `entry-voice/` |

각 축은 독립적으로 쓸 수 있습니다.

## 공개 API

부품을 바꿀 때 그 부품을 쓰는 쪽까지 고치고 싶지는 않습니다. 그래서 밖으로 내놓는 이름을 적게 골랐습니다. 지금은 16개입니다. 이름 하나를 더하거나 빼려면 테스트에 적어둔 목록도 고쳐야 합니다.

### 공개 exports 지도

아래 다섯 경로로 필요한 부품만 가져오세요. `package.json`에서는 패키지 정보를 읽을 수 있습니다.

| 하위 경로 | 파일 | 내놓는 이름 |
|---|---|---|
| `aside-kit/order/output` | `order/output.mjs` | `composeMessage`, `validateOutput`, `parseHeader`, `formatHeader`, `isComposedMessage`, `OUTPUT_LIMITS` |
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
| 하위 수준의 `api()`, `GET_METHODS`, `buildApiRequest` | 편집 규칙을 우회하는 길이 됩니다. Slack으로 가는 공개 경로는 `composeMessage`, `renderMessage` 하나뿐입니다. |
| 여러 번 쓰는 버튼 | 동의는 일회용입니다. 버튼은 `createGate().ask()`가 만든 요청 하나에 묶이고, 한 번 쓰이면 `replayed`로 거절됩니다. |
| `ALLOW_ANY_USER`, `allowAnyUser`, `isOwner`, `ownerId` | 라이브러리는 환경을 읽지 않습니다. `createGate({ ownerId })`는 인자로 받은 소유자만 통과시킵니다. 환경 변수는 CLI와 수신기 경계의 일이고 실험 전용입니다. |
| 상태 폴더 경로(`resolveStateDir`) | 저장 위치는 앱이 정합니다. `stateDir`은 `createGate`에 인자로 넘깁니다. |
| `MiniWebSocket`, `inspectFrameHeader`, 수신기 전체 | 이름을 열어도 수신기를 시작할 진입점이 없었습니다. 진입점이 생기면 그때 엽니다. 수신기는 `node panel/slack/receiver.mjs`로 실행합니다. |
| `THREAD_MARKER`, `parseClosing`, `splitThread`, `extractChoices` | 스레드 분리와 선택지 추출은 `validateOutput`의 반환값(`root`, `replies`, `header`, `closing`, `choices`) 하나로 읽습니다. |
| `autoSplit`, `rootMax` | 450자를 넘으면 실패하고 사람이 `===THREAD===`로 나눕니다. 대신 잘라 주는 기능과 환경 변수로 푸는 한도는 편집 지침과 모순입니다. |
| `streamStructuredChunks`, `taskUpdateChunk`, `feedbackButtonsBlock`, `buildTableBlock`, `buildLayoutBlock`, `createRegistry` | 생 청크 스트리밍과 카드 내부 부품은 열지 않습니다. 계획 스트리밍은 게이트와 작성된 메시지를 요구하는 `streamPlan` 하나로 갑니다. |
| `createKillSwitch`, `bindKillSwitch`, `createTraceSink`, `TRACE_GENESIS`, `boundUntrusted` | 멈춤, 기록, 일회용 검사는 `createGate` 한 문 뒤에 있습니다. 멈춤을 푸는 한 줄(`bindKillSwitch`)은 공개할 수 없습니다. |

## 로컬 예제

저장소 루트에서 아래 명령을 실행하세요. Slack 계정이나 네트워크 연결 없이 버튼의 동작을 확인할 수 있습니다.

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
- **글 답장으로 버튼을 거두는 범위는 DM입니다.** DM용 앱은 `message.im`을 구독하고 Agents는 메시지를 구독하지 않습니다. 따라서 채널에 올린 버튼 글에 글로 답해도 버튼이 자동으로 거두어지지 않습니다(클릭은 여전히 일회용입니다). 채널 글까지 넓히려면 `message.channels` 구독을 직접 추가해야 합니다. 버튼 글이 스레드 답글이어도, 같은 스레드의 열린 요청은 찾아서 거둡니다.
- **기록은 제자리 수정을 스스로 잡습니다.** `createGate`가 `<stateDir>/trace.jsonl`에 SHA-256 해시 사슬로 이어진 JSONL을 씁니다. 항목을 고치거나 지우거나 순서를 바꾸면 `verifyTrace`가 그 위치를 알려 주고, 해시가 덮지 않는 필드가 붙어도 거부합니다. 여러 프로세스가 같은 파일에 써도 잠금과 디스크 재독으로 사슬이 갈라지지 않고, 쓰다 죽어 마지막 줄만 깨졌다면 조각을 `trace.torn-<시각>`으로 옮기고 `trace.recovered`를 남긴 뒤 계속합니다. Slack 봇, 사용자, 앱 수준 토큰과 `hooks.slack.com/actions|commands/` 경로는 해시 전에 가려지고, 훅 결과에는 본문 대신 `sha256`만 남깁니다.
- **그러나 로컬 기록만으로는 잘라내기와 전체 재작성을 잡지 못합니다.** 상태 폴더에 쓸 수 있는 쪽(같은 사용자로 도는 에이전트)은 해시를 처음부터 다시 계산할 수 있습니다. 이를 잡으려면 파일 밖에 둔 anchor와 대조해야 합니다. `SLACK_TRACE_ANCHOR=1`을 켜면 수신기가 버튼을 닫을 때 Slack의 맥락 줄에 머리 해시 앞 12자를 붙입니다(`Selected "..." · 14:02 · trace 3fa9c1d2e4b7`, 기본은 `Selected "..." · 14:02`). 그 12자를 `gate.verify({ anchor })`나 `verifyTrace(lines, { anchor })`에 넘기면, 그 항목이 사슬에 아직 있는지 확인합니다. 같은 사용자 권한 아래에서 로컬 기록만으로 변조 불가를 만들 수는 없습니다.
- **Stop 버튼은 부분이 아니라 전체를 멈춥니다.** `gate.halt`는 `<stateDir>/halted.json`(`{ reason, channel, thread, at }`)을 동기로 쓰고, `AbortSignal`을 중단하고, `onHalt`를 부르고, 그다음 기록합니다(기록이 실패해도 멈춤은 막히지 않습니다). 수신기는 재시작해도 멈춘 채로 뜨고, `panel/slack/cli/slack.mjs`의 `post`와 `edit`, `stream` CLI는 이 파일이 있으면 종료 코드 3으로 끝납니다. 선택 설정 `ON_HALT_CMD`는 `ON_ACTION_CMD`와 같은 모양의 훅으로 에이전트 런타임에 정지를 전달합니다. 재개는 소유자가 `node panel/slack/receiver.mjs resume`을 실행하고 수신기를 다시 시작하는 명시적 행동이고, 기록에 남습니다. 범위는 전역입니다(어느 스레드의 Stop이든 모두 멈춥니다). 같은 사용자 권한이면 파일을 지울 수도 있으므로, 이것은 사고를 막는 안전장치이지 적대적 에이전트를 막는 경계가 아닙니다.
- **훅 자식 프로세스는 `SLACK_APP_TOKEN`을 물려받지 않습니다.** 봇 토큰만 남습니다.

## 화면 갤러리: Slack 관제실

[예전 구성도](./assets/github-hero.png)에는 도구 막대의 점과 그 뒤의 두 부품이 남아 있습니다. 아래 다섯 장은 Agents 결재함을 추가하기 전의 Slack 화면입니다.

| 화면 | 미리보기 | 설명 |
|---|---|---|
| Slack Apps 홈 (`/routines`) | ![Slack Routines Home](./assets/slack-apps-home-real.jpg) | Slack App Home의 활성·일시정지 루틴 목록 |
| Slack 스레드와 버튼 게이트 | ![Slack thread and buttons](./assets/slack-thread.png) | 선택지 두 개가 달린 스레드 |
| 모바일 Slack (라이트) | ![Mobile Slack Home Light](./assets/slack-home-real.jpg) | 역할별로 나눈 iPhone Slack 관제실 홈 |
| 모바일 Slack (다크) | ![Mobile Slack Home Dark](./assets/slack-dark-real.jpg) | 다크 모드 모바일 관제실과 채널 배치 |
| 앱 분리 이전 화면 | ![Before app split](./assets/slack-before-real.jpg) | 역할별 앱으로 나누기 전 단일 앱 Slack 홈 |

## 패키지

| 패키지 | 지원 환경 | 하는 일 | 문서 |
|---|---|---|---|
| [`panel/slack/`](./panel/slack/) | macOS, Linux, Windows (WSL / Git Bash) | 4개 Slack 앱 매니페스트와 SVG 아이콘(`agent`, `agents`, `browser`, `routines`), 출력 규격 집행 CLI, `Agents` 결재함 발신자 레지스트리(`agents.mjs`, `SLACK_AGENT`, `SLACK_BUTTONS`), Socket Mode 수신기, 스트리밍 응답, `/routines` + 선택적 Edge App Home 카드 | [`panel/slack/README.md`](./panel/slack/README.md) |
| [`magpie/`](./magpie/) | Node.js 20+ / Magpie 게이트웨이 | 옵션 주입형 게이트웨이 미들웨어와 훅(`tool-guard`, `skill-read-gate`, 커스텀 봇 `username` 우선 해석을 지원하는 `slack-thread`, `voice-transcribe`) | [`magpie/README.md`](./magpie/README.md) |

## 1분 검증을 먼저 해 주세요

Slack 토큰을 만들기 전에, 네트워크와 시스템 설정을 바꾸지 않는 검증부터 실행해 주세요.

```bash
npm test
npm run check:privacy
npm run check:syntax
```

- `npm test`는 출력 규칙(`test:order`), Slack payload 생성과 소유자 검사와 카드(`test:panel`), Magpie 게이트웨이 미들웨어(`test:magpie`), 공개 API(`test:public`: 경로별 이름 스냅샷 16개, 비공개 경로 차단, 일회용 선점, 영속 멈춤, hash 사슬, `examples/minimal-bot.mjs`, `order/output-cases.json` 일치)를 검사합니다.
- 외부 npm dependency가 없으므로 `npm install` 없이 바로 실행할 수 있습니다.

## 빠른 시작

### Slack 관제실: `panel/slack/`

1. 먼저 `npm run test:panel`로 로컬 검증을 실행합니다.
2. Slack 앱 관리 페이지에서 `panel/slack/apps/`의 manifest(`agent.yaml`, `agents.yaml`, `browser.yaml`, `routines.yaml` 중 필요한 것)로 앱을 만듭니다.
3. 워크스페이스에 설치한 뒤 Bot User OAuth Token과 `connections:write` 권한의 App-Level Token을 발급받습니다.
4. `panel/slack/.env.example`을 `panel/slack/.env`로 복사해 값을 채우고 수신기를 실행합니다.

```bash
cd panel/slack
cp .env.example .env
set -a; . ./.env; set +a
node receiver.mjs
```

별도 터미널에서 `panel/slack`으로 이동한 뒤 이 예제를 실행하세요. 임시 폴더에 발신자 한 명을 등록하고 Slack에 보내지 않고 카드 내용을 확인합니다.

```bash
state=$(mktemp -d)
printf '%s\n' '{"agents":{"helper":{"name":"Helper"}}}' > "$state/agents.json"
printf '**초안 검토**\n- 맥락: 초안을 다 썼습니다.\n- 할 일: 검토를 시작할지 정해주세요.\n' \
  | ASIDE_PANEL_STATE_DIR="$state" SLACK_AGENT=helper SLACK_BUTTONS='*Run,Hold' \
    ./cli/post.sh --dry-run C0123456789
```

자세한 내용은 [`panel/slack/README.md`](./panel/slack/README.md)와 [`panel/slack/README.en.md`](./panel/slack/README.en.md)를 참고해 주세요.

## 함께 쓰는 도구

`aside-cockpit`은 원격 클라이언트가 Aside 작업을 시작하고 같은 세션에서 결과를 확인하도록 연결합니다.

## 라이선스

[MIT](./LICENSE)
