# aside-kit `slack/`

[English README](./README.en.md)

`slack/`는 개인 Slack 에이전트 관제실을 위한 무의존성 부품입니다. Node.js 18 이상, bash, python3만 사용하며 외부 npm 패키지가 없습니다. macOS와 Linux에서 바로 실행할 수 있고, Windows에서는 Git Bash나 WSL처럼 bash가 있는 환경을 사용해 주세요.

이 패키지는 Aside 팀과 무관한 비공식 커뮤니티 키트의 일부입니다.

## 먼저 1분 검증

Slack 앱이나 토큰을 만들기 전에 로컬 검증부터 실행해 주세요. 네트워크 호출과 토큰이 없어도 됩니다.

```bash
node --test slack/tests/*.test.mjs slack/test.mjs
```

저장소 루트에서는 다음처럼 실행할 수 있습니다.

```bash
npm run test:slack
```

## 파일 구성

- `slack-app-manifest.yaml`: 최소 기본 Slack 앱 manifest입니다. Socket Mode, Agent view, DM 이벤트, 버튼 Interactivity를 켭니다.
- `slack-app-manifest.lab.yaml`: 기본 manifest에 `/lab`, `/routines` slash command를 추가한 실험용 Feature Lab manifest입니다.
- `manifests/`: 역할별로 나눈 4개 앱(`agent.yaml`, `browser.yaml`, `routines.yaml`, `pulse.yaml`)의 최소 권한 Slack manifest입니다.
- `prompt/slack-output-rules.ko.md`: 한국어 Slack 출력 규격입니다.
- `prompt/slack-output-rules.md`: 영어 Slack 출력 규격입니다.
- `scripts/slack-post.sh`: 표준 입력 본문을 Slack 글로 올립니다. `--dry-run`으로 네트워크 없이 payload를 확인할 수 있습니다.
- `scripts/slack-edit.sh`: 봇이 쓴 글을 같은 형식으로 고칩니다.
- `scripts/slack_cli.py`: post/edit/state-dir 구현체입니다. Python 표준 라이브러리만 사용합니다.
- `scripts/slack-feature.mjs`: Feature Lab plugin을 나열하고 켜고 끄는 로컬 CLI입니다.
- `lib/slack-buttons.mjs`: Socket Mode 상주 수신기입니다. 버튼, DM, slash command, modal submission을 받아 명령 훅이나 Feature Lab으로 전달합니다.
- `lib/slack-unbutton.mjs`: 사용자가 버튼 대신 글로 답했을 때 버튼 블록을 거둡니다.
- `lib/slack-stream.mjs`: Slack streaming reply와 구조화된 stream chunk helper입니다.
- `output.mjs`, `render.mjs`, `gate.mjs`, `stream.mjs`: 공개 하위 경로의 얇은 파일입니다. 이름을 하나씩 적고 구현은 `lib/`를 가리킵니다(`export *` 없음).
- `lib/output.mjs`: 순수 출력 규칙입니다. `composeMessage`가 `**owner / task**` 머리말을 찍고 450자 최상위 한도와 `===THREAD===` 분리를 강제합니다.
- `lib/render.mjs`: 구조화된 메시지를 Block Kit으로 바꾸는 순수 부품입니다. 버튼 만들기와 닫힘 상태 렌더링이 있습니다.
- `lib/gate.mjs`: 여러 에이전트를 위한 문 하나(`createGate`)입니다. 소유자 검사, 멈춤 latch, 일회용 선점, 잠금과 anchor가 있는 해시 사슬 기록, response URL 허용 목록이 있습니다.
- `lib/asks.mjs`: 일회용 요청 기록(`posts/<ID>.json`)과 원자적 선점입니다.
- `contracts/output-cases.json`: Node와 Python이 똑같이 통과시켜야 하는 공용 출력 규칙 사례입니다.
- `lib/owner-check.mjs`: 소유자 검사의 단일 구현입니다.
- `lib/state-dir.mjs`: JavaScript 상태 디렉터리 계약입니다. Python 구현과 같은 경로 규칙을 사용합니다.
- `lab/`: 실험용 Feature Lab plugin registry와 세 가지 plugin이 있습니다.

## Slack 앱 만들기

1. [Slack 앱 관리](https://api.slack.com/apps)에서 **Create New App → From a manifest**를 선택합니다.
2. 기본 사용이라면 `slack-app-manifest.yaml`을 붙여 넣습니다. Feature Lab slash command까지 시험하려면 `slack-app-manifest.lab.yaml`을 사용합니다.
3. 앱을 워크스페이스에 설치하고 Bot User OAuth Token을 복사합니다.
4. **Basic Information → App-Level Tokens**에서 `connections:write` 권한의 App-Level Token을 만듭니다.
5. `.env.example`을 `.env`로 복사하고 값을 채웁니다.

```bash
cp .env.example .env
set -a; . ./.env; set +a
```

토큰은 파일이나 명령행 인자에 직접 넣지 말고 환경변수로 전달해 주세요. 이 패키지는 OS 키체인을 읽지 않습니다.

### 4개 앱 분리 manifest와 아이콘

단일 앱 대신 역할별로 4개 앱을 나누어 쓸 때는 `slack/manifests/`의 최소 권한 manifest와 저장소 루트 `assets/icons/`의 SVG 아이콘을 짝지어 사용합니다.

| 앱 | Manifest | 아이콘 (`../assets/icons/`) | 역할 요약 |
| --- | --- | --- | --- |
| Agent | `manifests/agent.yaml` | `agent.svg` | 일반/복합 DM, Agent Sessions, `agent_session_stopped`, Interactivity |
| Browser | `manifests/browser.yaml` | `browser.svg` | URL/탭/캡처 DM, Agent Sessions, `agent_session_stopped`, Interactivity |
| Routines | `manifests/routines.yaml` | `routines.svg` | 정기 보고 DM, Agent Sessions, `agent_session_stopped`, App Home 루틴 목록, `/routines` slash command |
| Pulse | `manifests/pulse.yaml` | `pulse.svg` | 1-bit 신호 전용 App Home(`messages_tab_enabled: false`, `app_home_opened`만 구독). 홈에 띄울 내용은 직접 `views.publish`로 올립니다(수신기는 이벤트를 기록만 합니다). |

## 소유자 검사는 fail-closed입니다

수신기는 기본적으로 `SLACK_OWNER_ID`가 없으면 시작하지 않습니다. 버튼, DM, slash command, modal도 설정된 소유자가 아니면 무시합니다.

```bash
export SLACK_OWNER_ID=U0123456789
```

로컬 실험에서만 모든 사용자를 허용하려면 명시적으로 `ALLOW_ANY_USER=1`을 설정해야 합니다. 공유 워크스페이스에서는 사용하지 마세요.

## 글 올리기와 고치기

```bash
printf '안녕하세요. 첫 글입니다.' | ./scripts/slack-post.sh C0123456789
printf '스레드 답글입니다.' | ./scripts/slack-post.sh C0123456789 1712345678.000100
printf '고친 본문입니다.' | ./scripts/slack-edit.sh C0123456789 1712345678.000100
```

Slack에 보내지 않고 생성 JSON만 보려면 `--dry-run`을 사용해 주세요.

```bash
printf '1. 지금 하기\n2. 나중에 하기\n추천은 2번: 더 안전합니다.\n' \
  | ./scripts/slack-post.sh --dry-run C0123456789
```

`===THREAD===` 한 줄을 넣으면 위쪽은 최상위 글, 아래쪽은 스레드 답글로 나뉩니다. 답글은 최대 5개입니다.

최상위 글은 보이는 글자 450자까지입니다(CLI에서만 `SLACK_POST_MAX_ROOT`로 바꿀 수 있고 기본은 450이며 markdown 링크 주소는 세지 않음; 라이브러리는 환경 변수를 읽지 않습니다). 넘으면 `slack-post.sh`가 종료 코드 2로 멈추고 `===THREAD===`로 나누라고 알려 줍니다. `--dry-run`도 같은 검사를 하며, `SLACK_POST_ALLOW_LONG=1`이면 한 번만 건너뜁니다.

최상위 글은 `**owner / task**` 한 줄과 빈 줄로 시작하고, `prompt/slack-output-rules.md`에 적힌 대로 `All set.`, `Handed off.`, `Waiting on <대상>.` 중 하나로 닫습니다. `REQUIRE_HEADER=1`이면 최상위 글이 `**owner / task**` 머리말로 시작해야 하고, `REQUIRE_CLOSING=1`이면 맺음 줄이 있어야 합니다. 두 값의 CLI 기본은 검사하지 않음이고, 라이브러리(`composeMessage`, `validateOutput`)의 기본은 둘 다 필수입니다. v1.1부터 Node와 Python이 같은 규칙을 쓰므로 이전 `owner/desk kind YYYY-MM-DD` 머리말 형식은 더 받지 않습니다. 선택지는 최대 5개, 번호는 1부터, 굵은 글씨 안의 백틱과 한 줄에 몰아 쓴 선택지는 오류입니다. `halted.json`이 있으면(Stop 버튼 이후) `post`와 `edit`는 아무것도 보내지 않고 종료 코드 3으로 끝납니다.

`MENTION='직접 승인할 일'`을 설정하면 `SLACK_OWNER_ID` 사용자를 멘션합니다. `SLACK_OWNER_ID`가 없으면 멘션 글은 실패하므로 알림 누락을 줄일 수 있습니다.

## 번호 선택지 버튼

번호 선택지 바로 아래에 `추천은 N번:` 또는 `Recommendation: option N:`을 쓰면 버튼이 생깁니다.

```text
1. 지금 적용하기
2. 사본에서 더 시험하기
추천은 2번: 원본이 안전합니다.
```

수신기를 실행합니다.

```bash
node lib/slack-buttons.mjs
```

버튼 클릭과 DM은 `ON_ACTION_CMD`로 전달됩니다. 명령 안에서 `{kind}`, `{channel}`, `{ts}`, `{thread}`, `{action}`, `{label}`, `{prompt}`를 치환할 수 있고, 전체 사건 JSON은 stdin으로 들어갑니다. 치환자가 없으면 명령 뒤에 `kind channel ts thread action label` 인자가 붙습니다.

예시:

```bash
export ON_ACTION_CMD='aside session queue SESSION_ID {prompt}'
```

`SESSION_ID`는 실제 세션 id로 바꿔 주세요. 여러 세션으로 라우팅하려면 작은 wrapper script를 `ON_ACTION_CMD`에 연결하면 됩니다. 버튼을 누르면 actions 블록이 사라지고 누른 시간이 context 줄로 남습니다.

명령 훅이 없거나 실패하면 사건은 상태 디렉터리의 `queue.jsonl`에 보관됩니다. 큐가 1 MB를 넘으면 `queue.jsonl.1`으로 회전합니다.

## 스트리밍 답변

```bash
printf '스트리밍 본문' | node lib/slack-stream.mjs D0123456789 1712345678.000100
```

스트림은 스레드 전용입니다. `<thread_ts>` 없이 부르면 CLI는 종료 코드 2로, `streamReply`는 `ERR_THREAD_REQUIRED`로 멈춥니다. 최상위 글은 450자 규칙을 거쳐야 하기 때문입니다. `halted.json`이 있으면 CLI는 종료 코드 3으로 끝납니다.

actions 버튼이 필요한 메시지는 스트리밍 대신 `chat.postMessage`로 안전하게 폴백합니다. 공개 경로 `aside-kit/slack/stream`을 import하면 `streamReply`와 `setAgentStatus`를 직접 사용할 수 있습니다.

읽기 전용 Web API 메서드(`conversations.replies`, `conversations.history`, `conversations.info`, `users.info`, `auth.test`)는 쿼리 매개변수가 있는 HTTP GET으로 보냅니다. DM 스레드에서 CLI는 스트림을 `active` agent session 상태로 끝내고, `SLACK_SESSION_TITLE`이 있으면 세션 이름을 바꿉니다. DM에서는 `SLACK_OWNER_ID`가 스트림 수신자로 쓰입니다.

## 버튼 거두기

```bash
printf '원글 본문' | node lib/slack-unbutton.mjs C0123456789 1712345678.000100 '직접 답함'
```

본문을 stdin으로 주지 않으면 상태 디렉터리에 저장된 요청 기록(`posts/<ID>.json`)의 본문을 찾습니다. 없으면 `conversations.history` 읽기를 시도합니다. 이 CLI도 열린 요청을 먼저 선점(`posts/done/`으로 이동)한 뒤 화면을 고칩니다.

수신기도 이 일을 스스로 합니다. 버튼이 남은 글의 스레드에 직접 글로 답하면 `autoUnbuttonOnReply`가 그 스레드의 열린 요청을 먼저 선점하고, 기록한 뒤, 낡은 버튼을 거두며 `Replied in text "..." at 13:55 · trace 3fa9c1d2e4b7` 같은 메모를 남깁니다. 범위는 DM입니다(아래 "일회용 동의와 그 범위" 참고).

## 공개 부품

바깥 코드는 뒤에 있는 파일이 아니라 선별된 하위 경로를 import해야 합니다. 저장소 루트의 `examples/minimal-bot.mjs`가 네트워크 없이 이 부품들을 실행해 보여 줍니다. 이름 17개의 전체 지도는 루트 README에 있습니다.

| 하위 경로 | 파일 | 내놓는 이름 |
|---|---|---|
| `aside-kit/slack/output` | `output.mjs` | `composeMessage`, `validateOutput`, `parseHeader`, `formatHeader`, `OUTPUT_LIMITS` |
| `aside-kit/slack/render` | `render.mjs` | `renderMessage`, `renderClosed` |
| `aside-kit/slack/gate` | `gate.mjs` | `createGate`, `verifyTrace`, `isValidResponseUrl`, `HaltedError` |
| `aside-kit/slack/stream` | `stream.mjs` | `streamReply`, `setAgentStatus` |

```js
import { composeMessage } from "aside-kit/slack/output";
import { renderMessage, renderClosed } from "aside-kit/slack/render";
import { createGate, verifyTrace } from "aside-kit/slack/gate";
import { streamReply, setAgentStatus } from "aside-kit/slack/stream";
```

### 열지 않은 것과 그 이유

| 열지 않은 것 | 이유 |
|---|---|
| 날 `api()`, `GET_METHODS` | 편집 규칙을 우회하는 길이 됩니다. Slack으로 가는 공개 경로는 `composeMessage`, `renderMessage` 하나입니다. |
| 여러 번 쓰는 버튼 | 동의는 일회용입니다. 한 번 쓰인 요청은 `replayed`로 거절됩니다. |
| `ALLOW_ANY_USER` | 라이브러리는 환경을 읽지 않습니다. 환경 변수는 CLI와 수신기 경계의 일이고, 실험 전용입니다. |
| 상태 폴더 경로 | 참조 구현의 사정입니다. `createGate({ stateDir })`로 인자로 넘깁니다. |
| `MiniWebSocket`과 수신기 | 진입점이 없는 이름 44개였습니다. `startReceiver`가 생기면 엽니다. |
| `autoSplit`, `rootMax` | 450자를 넘으면 사람이 `===THREAD===`로 나눕니다. 대신 잘라 주거나 환경 변수로 푸는 한도는 편집 지침과 모순입니다. |

### output과 render: 편집 규칙이 불변식입니다

- `composeMessage({ owner, task, body, choices, recommended, reason, closing, thread })`는 검사와 분리를 한 번에 하고, 통과하면 얼린 결과를 줍니다. 아니면 `ERR_OUTPUT_<규칙>` 형태의 `.code`가 있는 오류를 던집니다. 머리말 `**owner / task**`는 인자로 받은 값으로 찍으므로, 본문이 머리말 모양 줄로 시작하면 거부합니다(모델이 쓴 글이 다른 에이전트 이름으로 서명할 수 없습니다). 규칙은 최상위 글 450자(상수, 환경 변수로 풀리지 않음), `---`와 대시와 `#` 제목 금지, 선택지는 2개에서 5개이고 번호는 1부터 붙여 줌, 굵은 글씨 안의 백틱과 한 줄에 몰아 쓴 선택지 금지, 머리말과 맺음 줄(`All set.`, `Handed off.`, `Waiting on <대상>.`) 필수입니다. 머리말이나 맺음을 빼려면 `requireHeader: false`, `requireClosing: false`를 이름으로 명시해야 합니다. 더 말하는 길은 `===THREAD===` 하나(최대 5개 답글)이고, 길어서 대신 잘라 주는 기능은 없습니다.
- `validateOutput(text, options)`는 날 글을 검사하는 길(CLI 경로)입니다. 기본값이 엄격하고(머리말과 맺음 필수), `{ ok, errors, warnings, length, max }`를 돌려줍니다. 같은 규칙을 Python `slack_cli.py post --dry-run`도 씁니다. `slack/contracts/output-cases.json`의 사례를 두 구현이 똑같이 통과시키는지 테스트가 확인합니다.
- `renderMessage(message, { ask })`는 `composeMessage`가 돌려준 것만 받습니다. 날 문자열이나 흉내 낸 객체는 `TypeError`입니다. 버튼 블록의 `block_id`는 `choices:<요청 ID>`라서 클릭이 어느 요청에 대한 것인지 알 수 있습니다.
- `renderClosed(messageOrBlocks, note)`는 버튼을 거둔 닫힘 상태를 만드는 하나뿐인 함수입니다. `note`의 `&`, `<`, `>`는 이스케이프되므로 `<!channel>` 같은 mrkdwn을 끼워 넣을 수 없습니다.
- `streamReply`는 스레드 전용입니다. `thread`가 없으면 `ERR_THREAD_REQUIRED`로 멈춥니다. 스트림이 450자 규칙을 우회하는 길이 되면 안 되기 때문입니다. `setAgentStatus`는 `processing`, `active`, `suspended`, `closed`를 설정하고, `title`이 있으면 세션 이름을 바꾸며, 세션 API가 거절되면 `assistant.threads.setStatus`로 폴백합니다.

### gate

`createGate({ ownerId, stateDir, onHalt })`는 소유자, 멈춤, 일회용 선점과 만료, 기록을 이 순서로 한 문에 묶습니다. 환경 변수는 읽지 않습니다.

- `gate.ask(message, { channel, thread })`는 요청 하나(`{ id, expiresAt }`)를 등록합니다. 기본 24시간입니다. 글을 올린 뒤 `gate.bind(ask, { channel, ts, thread })`로 위치를 알려 주면 글 답장이 그 요청을 찾을 수 있습니다.
- `gate.admit(payload)`는 `block_actions` 클릭을 판정해 `{ ok: true, askId, traceHead }` 또는 `{ ok: false, reason }`을 돌려줍니다. `reason`은 `not_owner`, `halted`, `replayed`, `expired`, `unknown`(열린 기록 없음)입니다. 기록을 쓸 수 없으면 행동을 기록 없이 허용하지 않고 `trace_failed`로 거절합니다.
- `gate.halt(reason, meta)`, `gate.signal`, `gate.isHalted()`, `gate.verify({ anchor })`, `gate.traceHead()`가 있습니다.

### 일회용 동의와 그 범위

수신기는 클릭을 받으면 **선점, 기록, 전달, 화면 갱신** 순으로 처리합니다. 선점은 `posts/<요청 ID>.json`을 `posts/done/`으로 `renameSync`하는 것이고, 이 이름 바꾸기는 원자적이라 클릭과 글 답장이 겹쳐도 하나만 통과합니다. 두 번째는 `ENOENT`로 실패하고 `replayed`로 거절됩니다. 열린 기록이 없는 클릭은 거절하고 기록합니다. 기록에는 `thread_ts`와 `expiresAt`(기본 24시간)이 들어 있어서, 일주일 전 승인 버튼은 `expired`로 거절되고, 버튼 글이 스레드 답글이어도 같은 스레드의 글 답장이 열린 요청을 찾습니다. Python `slack_cli.py`도 글을 올릴 때 같은 형식의 기록을 씁니다(`block_id`는 `choices:<ID>`). 수정(`slack-edit.sh`)은 그 글의 이전 요청을 모두 쓴 것으로 처리하고 새 요청을 등록합니다.

범위는 DM입니다. 번들 manifest는 `message.im`만 구독하므로 글로 답해 버튼을 거두는 동작은 DM에서만 일어납니다. 채널에 올린 버튼 글을 글 답장으로 거두려면 `message.channels` 구독을 직접 추가해야 합니다(manifest는 최소로 정직하게 유지합니다). 클릭의 일회용 보장은 채널에서도 같습니다. 이 버전 이전에 올린 버튼 글은 기록이 없으므로 클릭이 `unknown`으로 거절됩니다.

### Stop 버튼

수신기는 `agent_session_stopped` 이벤트를 듣고, 두 manifest가 이 이벤트를 기본으로 구독합니다. 이벤트가 오면 `gate.halt`가 다음을 합니다. 이벤트에 행위자가 있으면 소유자여야 합니다.

1. `<stateDir>/halted.json`(`{ reason, channel, thread, at }`)을 동기로 씁니다. 수신기를 다시 시작해도 멈춘 채로 뜨고, 로그에 그렇게 남습니다.
2. 실행 중인 훅을 `AbortSignal`로 중단합니다. 중단된 훅은 재시도 큐에 들어가지 않고 `route: "halted"`로 끝납니다.
3. 선택 설정 `ON_HALT_CMD`를 실행합니다. `ON_ACTION_CMD`와 같은 치환자(`{kind}`가 `halt`, `{channel}`, `{thread}`, `{label}`이 이유)를 쓰고, 같은 stdin JSON을 받으며, `SLACK_APP_TOKEN`이 빠진 환경에서 돕니다. `ON_ACTION_CMD`가 일을 넘기고 바로 끝나는 전달자라면, 실제 에이전트에게 정지를 알리는 것은 이 훅입니다.
4. 기록에 `halt`를 남깁니다. 멈춤이 먼저이고 기록이 나중이므로 기록이 실패해도 멈춤은 막히지 않습니다.

멈춘 동안 `onBlockActions`, `onDirectMessage`, `onSlashCommand`, `onViewSubmission`은 맨 위에서 멈춤을 확인하고, 상태 표시나 `conversations.replies`나 Lab plugin을 건드리기 전에 `Halted.` 한 줄과 `suspended` 상태만 돌려줍니다. 에이전트가 글을 올리는 길인 `scripts/slack_cli.py`의 `post`와 `edit`, `lib/slack-stream.mjs` CLI는 `halted.json`이 있으면 `halted` 메시지와 종료 코드 3으로 끝납니다(`--dry-run`은 보내지 않으므로 막지 않습니다).

재개는 소유자의 명시적 행동입니다. `node lib/slack-buttons.mjs resume`이 `halted.json`을 지우고 `resume` 항목을 기록에 남기며, 그다음 수신기를 다시 시작해야 합니다. 멈춤 범위는 전역입니다(어느 스레드의 Stop이든 모두 멈춥니다). 같은 사용자 권한이면 파일을 지울 수도 있으니, 이것은 사고를 막는 안전장치이지 적대적 에이전트를 막는 경계가 아닙니다. Stop 이벤트는 Slack 소켓으로 오므로 재연결 대기(최대 60초) 동안은 닿지 않습니다.

훅 자식 프로세스는 `SLACK_APP_TOKEN`(과 `TRACE_KEY`, `SLACK_TRACE_KEY`)을 물려받지 않습니다. `SLACK_BOT_TOKEN`은 훅이 답글을 올리는 데 쓰므로 남습니다.

### 기록 파일

`<stateDir>/trace.jsonl`은 수신기와 `createGate`가 쓰는 SHA-256 해시 사슬 JSONL입니다. 항목은 정확히 `seq`, `at`, `event`, `data`, `prevHash`, `hash`만 가지며, 이 밖의 필드가 붙으면 `verifyTrace`가 `unknown_field`로 거부합니다. 남기는 사건은 `action.accepted`, `action.rejected`(`not_owner`, `replayed`, `halted`, `expired`), `ask.closed`, `halt`, `resume`, `hook.result`(본문 대신 `sha256`)입니다. 쓸 때마다 잠금 파일을 잡고 디스크의 마지막 줄을 다시 읽으므로 수신기와 다른 프로세스가 같은 파일에 써도 사슬이 갈라지지 않습니다. 쓰다 죽어 마지막 줄만 깨졌다면 그 조각을 `trace.torn-<시각>`으로 옮기고 `trace.recovered`를 남긴 뒤 계속합니다. 다른 곳이 깨졌다면 진짜 변조 신호이므로 `ERR_TRACE_BROKEN`으로 멈춥니다. Slack 봇, 사용자, 앱 수준 토큰과 `hooks.slack.com/actions|commands/` 경로는 해시 전에 가려집니다.

이 사슬이 증명하는 것은 제자리 수정, 삭제, 순서 바꿈입니다. **끝부분 잘라내기와 전체 재작성은 로컬 해시만으로 잡을 수 없습니다.** 파일에 쓸 수 있는 쪽이 해시를 처음부터 다시 계산하면 통과하기 때문입니다. 이를 잡으려면 파일 밖의 anchor와 대조해야 합니다. 수신기가 버튼을 닫을 때 Slack의 맥락 줄에 머리 해시 앞 12자를 붙입니다(`Selected "..." at 14:02 · trace 3fa9c1d2e4b7`). `gate.verify({ anchor: "3fa9c1d2e4b7" })` 또는 `verifyTrace(lines, { anchor })`는 그 항목이 사슬에 아직 있는지 확인합니다. 같은 사용자 권한 아래에서 로컬 기록만으로 변조 불가를 만들 수는 없습니다.

## 상태 디렉터리

JavaScript와 Python 구현은 같은 규칙을 사용합니다.

1. `SLACK_BUTTONS_STATE_DIR`
2. `XDG_STATE_HOME/aside-kit-slack`
3. `LOCALAPPDATA/aside-kit-slack`
4. `~/.local/state/aside-kit-slack`

실제 해석 결과는 다음 명령으로 확인할 수 있습니다.

```bash
python3 scripts/slack_cli.py state-dir
```

## Feature Lab

Feature Lab은 실험용입니다. v1에는 세 plugin만 포함됩니다.

- `streaming-plan`: plan/task update chunk, source chip, feedback button 시연
- `block-kit-demo`: layout/table block, modal, select menu, datepicker 시연
- `slash-commands`: `/lab`와 `/routines`로 plugin 상태 확인, 토글, panel, demo 실행

로컬 CLI:

```bash
node scripts/slack-feature.mjs ls --json
node scripts/slack-feature.mjs on streaming-plan
node scripts/slack-feature.mjs off streaming-plan
node scripts/slack-feature.mjs toggle streaming-plan
```

설정 파일은 기본적으로 상태 디렉터리의 `features.json`입니다. `ASIDE_SLACK_FEATURES_CONFIG` 또는 `SLACK_FEATURES_CONFIG`로 바꿀 수 있습니다.

수신기에서 Lab 이벤트를 받으려면 다음을 설정하고 `slack-app-manifest.lab.yaml`로 만든 앱을 사용해 주세요.

```bash
export ASIDE_SLACK_LAB=1
```

`/routines`는 `/lab`의 호환 별칭입니다. slash command는 스레드 안에서 호출할 수 없습니다.

## 3분해 봇 아이콘과 Aside 다크 테마

저장소 루트의 [`assets/icons/`](../assets/icons/)에 워크스페이스와 봇 프로필에 바로 올릴 수 있는 SVG 3종이 들어 있습니다.

- `browser.svg`: 바깥 원 (`Browser` / 하네스)
- `routines.svg`: 기울어진 타원 (`Routines` 봇)
- `agent.svg`: X형 네 갈래 별 (`Agent` 봇)

Slack 데스크톱 사용자 지정 테마(Preferences → Themes → Create a custom theme)에 아래 4색 문자열을 붙여 넣으면 Aside 다크 톤에 맞출 수 있습니다(선택색 `#0069A8`은 흰 글자 대비 5.86:1로 WCAG AA를 충족합니다. Slack 커스텀 테마는 데스크톱 개인 설정이며 모바일 앱에서는 워크스페이스 이름과 봇 아이콘만 공유됩니다).

```text
#171717,#0069A8,#00C950,#FB2C36
```

## 검증 범위

자가 테스트는 manifest, 출력 규격, shell script 구문, dry-run payload, 명령 훅 인자와 stdin, WebSocket 4 MB 제한, reconnect backoff, queue rotation, 소유자 fail-closed 동작, JavaScript와 Python 상태 경로 일치, Feature Lab core와 plugin, Feature Lab CLI를 확인합니다.
