# aside-kit `panel/slack/`

[English README](./README.en.md)

`panel/slack/`은 개인 Slack 에이전트 관제실을 위한 무의존성 부품입니다. Node.js 20 이상과 bash만 사용하며 외부 npm 패키지가 없습니다. macOS와 Linux에서 바로 실행할 수 있고, Windows에서는 Git Bash나 WSL처럼 bash가 있는 환경을 사용해 주세요.

이 패키지는 Aside 팀과 무관한 비공식 커뮤니티 키트의 일부입니다.

## 먼저 1분 검증

Slack 앱이나 토큰을 만들기 전에 로컬 검증부터 실행해 주세요. 네트워크 호출과 토큰이 없어도 됩니다. 저장소 루트에서 실행합니다.

```bash
npm run test:panel
```

## 파일 구성

- `apps/`: 역할별로 나눈 4개 앱(`agent`, `agents`, `browser`, `routines`)의 최소 권한 Slack manifest(`*.yaml`)와 SVG 아이콘(`*.svg`)입니다.
- `agents.mjs`: `Agents` 결재함용 발신자 레지스트리(`<stateDir>/agents.json` 또는 `SLACK_AGENTS_CONFIG`)에서 `SLACK_AGENT` 키를 `username`·`icon_url`·`icon_emoji`로 해석합니다.
- `cli/slack.mjs`: post/edit/stream/state-dir 구현체입니다. Node 표준 라이브러리만 사용하며, 검사는 `order/output.mjs`의 `validateOutput`이 합니다.
- `cli/post.sh`, `cli/edit.sh`: `slack.mjs`를 부르는 얇은 wrapper입니다.
- `receiver.mjs`: Socket Mode 상주 수신기입니다. 버튼, DM, slash command, modal submission을 받아 명령 훅이나 카드로 전달합니다.
- `unbutton.mjs`: 사용자가 버튼 대신 글로 답했을 때 버튼 블록을 거둡니다.
- `stream.mjs`: Slack streaming reply와 `streamPlan` helper입니다.
- `render.mjs`: 구조화된 메시지를 Block Kit으로 바꾸는 순수 부품입니다. 버튼 만들기와 닫힘 상태 렌더링이 있습니다.
- `gate.mjs`: 여러 에이전트를 위한 문 하나(`createGate`)입니다. 소유자 검사, 멈춤 latch, 일회용 선점, 잠금과 anchor가 있는 해시 사슬 기록, response URL 허용 목록이 있습니다.
- `asks.mjs`: 일회용 요청 기록(`posts/<ID>.json`)과 원자적 선점입니다.
- `cards.mjs`와 `cards/`: 항상 켜진 카드입니다. `plan`(피드백 버튼), `table`(표 블록), `routines`(`/routines` 명령)가 내장이고, 사용자 카드는 `createCards({ cards })` 인자로 더합니다.
- `owner.mjs`: 소유자 검사의 단일 구현입니다.
- `state-dir.mjs`: 상태 디렉터리 계약입니다.
- `trace.mjs`, `api.mjs`: 해시 사슬 기록과 Slack Web API 전송입니다.

출력 규칙의 원천은 이 폴더가 아니라 저장소 루트의 `order/`입니다. `order/output.mjs`가 `composeMessage`로 `**owner / task**` 머리말을 찍고 450자 최상위 한도와 `===THREAD===` 분리를 강제하고, `order/output-cases.json`이 CLI와 라이브러리가 똑같이 통과시켜야 하는 공용 사례입니다.

## Slack 앱 만들기

1. [Slack 앱 관리](https://api.slack.com/apps)에서 **Create New App → From a manifest**를 선택합니다.
2. `apps/`의 역할별 manifest를 붙여 넣습니다.
3. 앱을 워크스페이스에 설치하고 Bot User OAuth Token을 복사합니다.
4. **Basic Information → App-Level Tokens**에서 `connections:write` 권한의 App-Level Token을 만듭니다.
5. `.env.example`을 `.env`로 복사하고 값을 채웁니다.

```bash
cp .env.example .env
set -a; . ./.env; set +a
```

토큰은 파일이나 명령행 인자에 직접 넣지 말고 환경변수로 전달해 주세요. 이 패키지는 OS 키체인을 읽지 않습니다.

### 4개 앱 manifest와 아이콘

| 아이콘 | 앱 | Manifest | 역할 요약 |
| --- | --- | --- | --- |
| <img src="./apps/agent.svg" width="24" height="24" alt="Agent 아이콘"> | Agent | `apps/agent.yaml` | 일반/복합 DM, Agent Sessions, `agent_session_stopped`, Interactivity |
| <img src="./apps/agents.svg" width="24" height="24" alt="Agents 아이콘"> | Agents | `apps/agents.yaml` | 외부 에이전트 원격 승인·핸드오프 결재함(`chat:write`, `chat:write.customize`, Socket Mode, Interactivity, `home_tab_enabled: false`) |
| <img src="./apps/browser.svg" width="24" height="24" alt="Browser 아이콘"> | Browser | `apps/browser.yaml` | URL/탭/캡처 DM, Agent Sessions, `agent_session_stopped`, Interactivity |
| <img src="./apps/routines.svg" width="24" height="24" alt="Routines 아이콘"> | Routines | `apps/routines.yaml` | 정기 보고 DM, Agent Sessions, `agent_session_stopped`, App Home 루틴 목록(+ 선택적 읽기 전용 Edge 섹션), `/routines [ls\|status]` |

## 소유자 검사는 fail-closed입니다

수신기는 기본적으로 `SLACK_OWNER_ID`가 없으면 시작하지 않습니다. 버튼, DM, slash command, modal도 설정된 소유자가 아니면 무시합니다.

```bash
export SLACK_OWNER_ID=U0123456789
```

로컬 실험에서만 모든 사용자를 허용하려면 명시적으로 `ALLOW_ANY_USER=1`을 설정해야 합니다. 공유 워크스페이스에서는 사용하지 마세요.

## 글 올리기와 고치기

```bash
printf '안녕하세요. 첫 글입니다.' | ./cli/post.sh C0123456789
printf '스레드 답글입니다.' | ./cli/post.sh C0123456789 1712345678.000100
printf '고친 본문입니다.' | ./cli/edit.sh C0123456789 1712345678.000100
```

Slack에 보내지 않고 생성 JSON만 보려면 `--dry-run`을 사용해 주세요.

```bash
printf '1. 지금 하기\n2. 나중에 하기\n추천은 2번: 더 안전합니다.\n' \
  | ./cli/post.sh --dry-run C0123456789
```

`===THREAD===` 한 줄을 넣으면 위쪽은 최상위 글, 아래쪽은 스레드 답글로 나뉩니다. 답글은 최대 5개입니다.

최상위 글은 보이는 글자 450자까지입니다(상수이고 markdown 링크 주소는 세지 않음). 넘으면 `post.sh`가 종료 코드 2로 멈추고 `===THREAD===`로 나누라고 알려 줍니다. `--dry-run`도 같은 검사를 합니다. 한도를 푸는 환경 변수는 없습니다.

최상위 글은 `**owner / task**` 한 줄과 빈 줄로 시작하고, `order/output.md`에 적힌 대로 `All set.`, `Handed off.`, `Waiting on <대상>.` 중 하나로 닫습니다. `REQUIRE_HEADER=1`이면 최상위 글이 `**owner / task**` 머리말로 시작해야 하고, `REQUIRE_CLOSING=1`이면 맺음 줄이 있어야 합니다. 두 값의 CLI 기본은 검사하지 않음이고, 라이브러리(`composeMessage`, `validateOutput`)의 기본은 둘 다 필수입니다. 선택지는 최대 5개, 번호는 1부터, 굵은 글씨 안의 백틱과 한 줄에 몰아 쓴 선택지는 오류입니다. `halted.json`이 있으면(Stop 버튼 이후) `post`와 `edit`는 아무것도 보내지 않고 종료 코드 3으로 끝납니다.

`MENTION='직접 승인할 일'`을 설정하면 `SLACK_OWNER_ID` 사용자를 멘션합니다. `SLACK_OWNER_ID`가 없으면 멘션 글은 실패하므로 알림 누락을 줄일 수 있습니다.

## Agents 결재함 (`SLACK_AGENT`, `SLACK_BUTTONS`, `agents.json`)

Agents는 여러 에이전트의 요청을 Slack 채널에 모읍니다. 별도의 앱 홈은 없습니다. `chat:write.customize` 권한으로 카드마다 발신자 이름과 아이콘을 표시합니다. 이 표시는 발신자 인증을 대신하지 않습니다.

상태 디렉터리에 `agents.json`(또는 `SLACK_AGENTS_CONFIG` 경로)을 두고 에이전트별 `name`(또는 `username`)과 `https://` `icon_url`(또는 `icon_emoji`)을 등록합니다.

```json
{
  "agents": {
    "helper": {
      "name": "Helper",
      "icon_url": "https://example.com/icons/helper.png"
    }
  }
}
```

글을 올릴 때 `SLACK_AGENT`로 발신자를 고르고, 번호 선택지 대신 독립 버튼이 필요하면 `SLACK_BUTTONS`(쉼표 구분 문자열 `"*Run,Hold"` 또는 `[{ "label": "Run", "primary": true }, "Hold"]` JSON 배열, 1~5개, `*` 접두사가 primary)를 넘깁니다.

```bash
state=$(mktemp -d)
printf '%s\n' '{"agents":{"helper":{"name":"Helper"}}}' > "$state/agents.json"
printf '**초안 검토**\n- 맥락: 초안을 다 썼습니다.\n- 할 일: 검토를 시작할지 정해주세요.\n' \
  | ASIDE_PANEL_STATE_DIR="$state" SLACK_AGENT=helper SLACK_BUTTONS='*Run,Hold' \
    ./cli/post.sh --dry-run C0123456789
```

이 예제는 Slack에 글을 올리지 않습니다. 실제로 사용할 때는 앱을 채널에 초대하고, 발신기와 수신기가 같은 상태 폴더를 쓰도록 설정하세요. `Run`과 `Hold`는 버튼 이름입니다. 클릭했을 때 할 일은 `ON_ACTION_CMD`에서 정합니다.

`magpie/entry-slack-thread/slack-thread.hooks.ts`는 스레드 문맥을 읽을 때 `bot_profile.name`보다 `chat:write.customize`로 찍힌 `username`을 우선 사용해 어떤 에이전트가 올린 카드인지 그대로 보존합니다.

## 번호 선택지 버튼

번호 선택지 바로 아래에 `추천은 N번:` 또는 `Recommendation: option N:`을 쓰면 버튼이 생깁니다.

```text
1. 지금 적용하기
2. 사본에서 더 시험하기
추천은 2번: 원본이 안전합니다.
```

수신기를 실행합니다.

```bash
node receiver.mjs
```

버튼 클릭과 DM은 `ON_ACTION_CMD`로 전달됩니다. 명령 안에서 `{kind}`, `{channel}`, `{ts}`, `{thread}`, `{action}`, `{label}`, `{prompt}`를 치환할 수 있고, 전체 사건 JSON은 stdin으로 들어갑니다. 치환자가 없으면 명령 뒤에 `kind channel ts thread action label` 인자가 붙습니다.

예시:

```bash
export ON_ACTION_CMD='aside session queue SESSION_ID {prompt}'
```

`SESSION_ID`는 실제 세션 id로 바꿔 주세요. 여러 세션으로 라우팅하려면 작은 wrapper script를 `ON_ACTION_CMD`에 연결하면 됩니다. 버튼을 누르면 actions 블록이 사라지고 누른 시간이 context 줄로 남습니다.

명령 훅이 없거나 실패하면 사건은 상태 디렉터리의 `queue.jsonl`에 보관됩니다. 큐가 1 MB를 넘으면 `queue.jsonl.1`으로 회전합니다.

## 카드와 `/routines`

slash command와 `choice_`가 아닌 버튼 action, modal submission은 카드로 갑니다. 카드는 항상 켜져 있습니다. 내장 카드는 `plan`(스트리밍 계획의 피드백 버튼), `table`(표 블록), `routines`입니다. 사용자 카드는 `{ id, onSlashCommand, onAction, onViewSubmission, onEvent }` 모양으로 `createCards({ cards })`에 전달합니다. 카드가 던지면 기록하고 건너뛰며, 멈춘 게이트나 소유자 아닌 행위자의 전달은 모두 거절됩니다.

`/routines ls`와 `/routines status`는 로컬 Aside `state.db`를 읽기 전용으로 조회해 루틴 목록과 실행 기록을 보여 줍니다. DB가 없거나 열 수 없으면 그 상태를 정직하게 답합니다.

## 스트리밍 답변

```bash
printf '스트리밍 본문' | node cli/slack.mjs stream D0123456789 1712345678.000100
```

스트림은 스레드 전용입니다. `<thread_ts>` 없이 부르면 CLI는 종료 코드 2로, `streamReply`는 `ERR_THREAD_REQUIRED`로 멈춥니다. 최상위 글은 450자 규칙을 거쳐야 하기 때문입니다. `halted.json`이 있으면 CLI는 종료 코드 3으로 끝납니다.

actions 버튼이 필요한 메시지는 스트리밍 대신 `chat.postMessage`로 안전하게 폴백합니다. 공개 경로 `aside-kit/panel/slack/stream`을 import하면 `streamReply`, `streamPlan`, `setAgentStatus`를 직접 사용할 수 있습니다. `streamPlan`은 게이트와 `composeMessage`가 만든 메시지를 요구하고, 계획 갱신과 작업 갱신 chunk, 피드백 버튼을 스트리밍합니다.

읽기 전용 Web API 메서드(`conversations.replies`, `conversations.history`, `conversations.info`, `users.info`, `auth.test`)는 쿼리 매개변수가 있는 HTTP GET으로 보냅니다. DM 스레드에서 CLI는 스트림을 `active` agent session 상태로 끝내고, `SLACK_SESSION_TITLE`이 있으면 세션 이름을 바꿉니다. DM에서는 `SLACK_OWNER_ID`가 스트림 수신자로 쓰입니다.

## 버튼 거두기

본문을 stdin으로 주지 않으면 상태 디렉터리에 저장된 요청 기록(`posts/<ID>.json`)의 본문을 찾습니다. 없으면 `conversations.history` 읽기를 시도합니다. 이 길도 열린 요청을 먼저 선점(`posts/done/`으로 이동)한 뒤 화면을 고칩니다.

수신기도 이 일을 스스로 합니다. 버튼이 남은 글의 스레드에 직접 글로 답하면 `autoUnbuttonOnReply`가 그 스레드의 열린 요청을 먼저 선점하고, 기록한 뒤, 낡은 버튼을 거두며 `Replied "..." · 13:55`(`SLACK_TRACE_ANCHOR=1`이면 `· trace 3fa9c1d2e4b7` 포함) 같은 메모를 남깁니다. 범위는 DM입니다(아래 "일회용 동의와 그 범위" 참고).

## 공개 부품

바깥 코드는 뒤에 있는 파일이 아니라 선별된 하위 경로를 import해야 합니다. 저장소 루트의 `examples/minimal-bot.mjs`가 네트워크 없이 이 부품들을 실행해 보여 줍니다. 이름 16개의 전체 지도는 루트 README에 있습니다.

| 하위 경로 | 내놓는 이름 |
|---|---|
| `aside-kit/order/output` | `composeMessage`, `validateOutput`, `parseHeader`, `formatHeader`, `isComposedMessage`, `OUTPUT_LIMITS` |
| `aside-kit/panel/slack/render` | `renderMessage`, `renderClosed` |
| `aside-kit/panel/slack/gate` | `createGate`, `verifyTrace`, `isValidResponseUrl`, `HaltedError` |
| `aside-kit/panel/slack/stream` | `streamReply`, `streamPlan`, `setAgentStatus` |
| `aside-kit/panel/slack/cards` | `createCards` |

```js
import { composeMessage } from "aside-kit/order/output";
import { renderMessage, renderClosed } from "aside-kit/panel/slack/render";
import { createGate, verifyTrace } from "aside-kit/panel/slack/gate";
import { streamReply, setAgentStatus } from "aside-kit/panel/slack/stream";
```

### 열지 않은 것과 그 이유

| 열지 않은 것 | 이유 |
|---|---|
| 하위 수준의 `api()`, `GET_METHODS` | 편집 규칙을 우회하는 길이 됩니다. Slack으로 가는 공개 경로는 `composeMessage`, `renderMessage` 하나입니다. |
| 여러 번 쓰는 버튼 | 동의는 일회용입니다. 한 번 쓰인 요청은 `replayed`로 거절됩니다. |
| `ALLOW_ANY_USER` | 라이브러리는 환경을 읽지 않습니다. 환경 변수는 CLI와 수신기 경계의 일이고, 실험 전용입니다. |
| 상태 폴더 경로 | 참조 구현의 사정입니다. `createGate({ stateDir })`로 인자로 넘깁니다. |
| `MiniWebSocket`과 수신기 | 진입점이 없는 이름들입니다. 진입점이 생기면 엽니다. |
| `autoSplit`, `rootMax` | 450자를 넘으면 사람이 `===THREAD===`로 나눕니다. 대신 잘라 주거나 환경 변수로 푸는 한도는 편집 지침과 모순입니다. |

### output과 render: 편집 규칙이 불변식입니다

- `composeMessage({ owner, task, body, choices, recommended, reason, closing, thread })`는 검사와 분리를 한 번에 하고, 통과하면 얼린 결과를 줍니다. 아니면 `ERR_OUTPUT_<규칙>` 형태의 `.code`가 있는 오류를 던집니다. 머리말 `**owner / task**`는 인자로 받은 값으로 찍으므로, 본문이 머리말 모양 줄로 시작하면 거부합니다(모델이 쓴 글이 다른 에이전트 이름으로 서명할 수 없습니다). 규칙은 최상위 글 450자(상수, 환경 변수로 풀리지 않음), `---`와 대시와 `#` 제목 금지, 선택지는 2개에서 5개이고 번호는 1부터 붙여 줌, 굵은 글씨 안의 백틱과 한 줄에 몰아 쓴 선택지 금지, 머리말과 맺음 줄(`All set.`, `Handed off.`, `Waiting on <대상>.`) 필수입니다. 머리말이나 맺음을 빼려면 `requireHeader: false`, `requireClosing: false`를 이름으로 명시해야 합니다. 더 말하는 길은 `===THREAD===` 하나(최대 5개 답글)이고, 길어서 대신 잘라 주는 기능은 없습니다.
- `validateOutput(text, options)`는 날 글을 검사하는 길(CLI 경로)입니다. 기본값이 엄격하고(머리말과 맺음 필수), `{ ok, errors, warnings, length, max }`를 돌려줍니다. CLI의 `post --dry-run`도 같은 함수를 씁니다. `order/output-cases.json`의 사례를 두 길이 똑같이 통과시키는지 테스트가 확인합니다.
- `renderMessage(message, { ask })`는 `composeMessage`가 돌려준 것만 받습니다. 날 문자열이나 흉내 낸 객체는 `TypeError`입니다. 버튼 블록의 `block_id`는 `choices:<요청 ID>`라서 클릭이 어느 요청에 대한 것인지 알 수 있습니다.
- `renderClosed(messageOrBlocks, note)`는 버튼을 거둔 닫힘 상태를 만드는 하나뿐인 함수입니다. `note`의 `&`, `<`, `>`는 이스케이프되므로 `<!channel>` 같은 mrkdwn을 끼워 넣을 수 없습니다.
- `streamReply`는 스레드 전용입니다. `thread`가 없으면 `ERR_THREAD_REQUIRED`로 멈춥니다. 스트림이 450자 규칙을 우회하는 길이 되면 안 되기 때문입니다. `setAgentStatus`는 `processing`, `active`, `suspended`, `closed`를 설정하고, `title`이 있으면 세션 이름을 바꾸며, 세션 API가 거절되면 `assistant.threads.setStatus`로 폴백합니다.

### gate

`createGate({ ownerId, stateDir, onHalt })`는 소유자, 멈춤, 일회용 선점과 만료, 기록을 이 순서로 한 문에 묶습니다. 환경 변수는 읽지 않습니다.

- `gate.ask(message, { channel, thread })`는 요청 하나(`{ id, expiresAt }`)를 등록합니다. 기본 24시간입니다. 글을 올린 뒤 `gate.bind(ask, { channel, ts, thread })`로 위치를 알려 주면 글 답장이 그 요청을 찾을 수 있습니다.
- `gate.admit(payload)`는 `block_actions` 클릭을 판정해 `{ ok: true, askId, traceHead }` 또는 `{ ok: false, reason }`을 돌려줍니다. `reason`은 `not_owner`, `halted`, `replayed`, `expired`, `unknown`(열린 기록 없음)입니다. 기록을 쓸 수 없으면 행동을 기록 없이 허용하지 않고 `trace_failed`로 거절합니다.
- `gate.halt(reason, meta)`, `gate.signal`, `gate.isHalted()`, `gate.verify({ anchor })`, `gate.traceHead()`가 있습니다.

### 일회용 동의와 그 범위

수신기는 클릭을 받으면 **선점, 기록, 전달, 화면 갱신** 순으로 처리합니다. 선점은 `posts/<요청 ID>.json`을 `posts/done/`으로 `renameSync`하는 것이고, 이 이름 바꾸기는 원자적이라 클릭과 글 답장이 겹쳐도 하나만 통과합니다. 두 번째는 `ENOENT`로 실패하고 `replayed`로 거절됩니다. 열린 기록이 없는 클릭은 거절하고 기록합니다. 기록에는 `thread_ts`와 `expiresAt`(기본 24시간)이 들어 있어서, 일주일 전 승인 버튼은 `expired`로 거절되고, 버튼 글이 스레드 답글이어도 같은 스레드의 글 답장이 열린 요청을 찾습니다. CLI도 글을 올릴 때 같은 형식의 기록을 씁니다(`block_id`는 `choices:<ID>`). 수정(`edit.sh`)은 그 글의 이전 요청을 모두 쓴 것으로 처리하고 새 요청을 등록합니다.

범위는 DM입니다. DM용 앱은 `message.im`을 구독하고 Agents는 메시지를 구독하지 않으므로 글로 답해 버튼을 거두는 동작은 DM에서만 일어납니다. 채널에 올린 버튼 글을 글 답장으로 거두려면 `message.channels` 구독을 직접 추가해야 합니다(manifest는 최소로 정직하게 유지합니다). 클릭의 일회용 보장은 채널에서도 같습니다. 이 버전 이전에 올린 버튼 글은 기록이 없으므로 클릭이 `unknown`으로 거절됩니다.

### Stop 버튼

수신기는 `agent_session_stopped` 이벤트를 듣습니다. 이벤트가 오면 `gate.halt`가 다음을 합니다. 이벤트에 행위자가 있으면 소유자여야 합니다.

1. `<stateDir>/halted.json`(`{ reason, channel, thread, at }`)을 동기로 씁니다. 수신기를 다시 시작해도 멈춘 채로 뜨고, 로그에 그렇게 남습니다.
2. 실행 중인 훅을 `AbortSignal`로 중단합니다. 중단된 훅은 재시도 큐에 들어가지 않고 `route: "halted"`로 끝납니다.
3. 선택 설정 `ON_HALT_CMD`를 실행합니다. `ON_ACTION_CMD`와 같은 치환자(`{kind}`가 `halt`, `{channel}`, `{thread}`, `{label}`이 이유)를 쓰고, 같은 stdin JSON을 받으며, `SLACK_APP_TOKEN`이 빠진 환경에서 돕니다. `ON_ACTION_CMD`가 일을 넘기고 바로 끝나는 전달자라면, 실제 에이전트에게 정지를 알리는 것은 이 훅입니다.
4. 기록에 `halt`를 남깁니다. 멈춤이 먼저이고 기록이 나중이므로 기록이 실패해도 멈춤은 막히지 않습니다.

멈춘 동안 `onBlockActions`, `onDirectMessage`, `onSlashCommand`, `onViewSubmission`은 맨 위에서 멈춤을 확인하고, 상태 표시나 `conversations.replies`나 카드를 건드리기 전에 `Halted.` 한 줄과 `suspended` 상태만 돌려줍니다. 에이전트가 글을 올리는 길인 `cli/slack.mjs`의 `post`와 `edit`, `stream`은 `halted.json`이 있으면 `halted` 메시지와 종료 코드 3으로 끝납니다(`--dry-run`은 보내지 않으므로 막지 않습니다).

재개는 소유자의 명시적 행동입니다. `node receiver.mjs resume`이 `halted.json`을 지우고 `resume` 항목을 기록에 남기며, 그다음 수신기를 다시 시작해야 합니다. 멈춤 범위는 전역입니다(어느 스레드의 Stop이든 모두 멈춥니다). 같은 사용자 권한이면 파일을 지울 수도 있으니, 이것은 사고를 막는 안전장치이지 적대적 에이전트를 막는 경계가 아닙니다. Stop 이벤트는 Slack 소켓으로 오므로 재연결 대기(최대 60초) 동안은 닿지 않습니다.

훅 자식 프로세스는 `SLACK_APP_TOKEN`(과 `TRACE_KEY`, `SLACK_TRACE_KEY`)을 물려받지 않습니다. `SLACK_BOT_TOKEN`은 훅이 답글을 올리는 데 쓰므로 남습니다.

### 기록 파일

`<stateDir>/trace.jsonl`은 수신기와 `createGate`가 쓰는 SHA-256 해시 사슬 JSONL입니다. 항목은 정확히 `seq`, `at`, `event`, `data`, `prevHash`, `hash`만 가지며, 이 밖의 필드가 붙으면 `verifyTrace`가 `unknown_field`로 거부합니다. 남기는 사건은 `action.accepted`, `action.rejected`(`not_owner`, `replayed`, `halted`, `expired`), `ask.closed`, `halt`, `resume`, `hook.result`(본문 대신 `sha256`)입니다. 쓸 때마다 잠금 파일을 잡고 디스크의 마지막 줄을 다시 읽으므로 수신기와 다른 프로세스가 같은 파일에 써도 사슬이 갈라지지 않습니다. 쓰다 죽어 마지막 줄만 깨졌다면 그 조각을 `trace.torn-<시각>`으로 옮기고 `trace.recovered`를 남긴 뒤 계속합니다. 다른 곳이 깨졌다면 진짜 변조 신호이므로 `ERR_TRACE_BROKEN`으로 멈춥니다. Slack 봇, 사용자, 앱 수준 토큰과 `hooks.slack.com/actions|commands/` 경로는 해시 전에 가려집니다.

이 사슬이 증명하는 것은 제자리 수정, 삭제, 순서 바꿈입니다. **끝부분 잘라내기와 전체 재작성은 로컬 해시만으로 잡을 수 없습니다.** 파일에 쓸 수 있는 쪽이 해시를 처음부터 다시 계산하면 통과하기 때문입니다. 이를 잡으려면 파일 밖의 anchor와 대조해야 합니다. `SLACK_TRACE_ANCHOR=1`을 켜면 수신기가 버튼을 닫을 때 Slack의 맥락 줄에 머리 해시 앞 12자를 붙입니다(`Selected "..." · 14:02 · trace 3fa9c1d2e4b7`, 기본은 `Selected "..." · 14:02`). `gate.verify({ anchor: "3fa9c1d2e4b7" })` 또는 `verifyTrace(lines, { anchor })`는 그 항목이 사슬에 아직 있는지 확인합니다. 같은 사용자 권한 아래에서 로컬 기록만으로 변조 불가를 만들 수는 없습니다.

## 상태 디렉터리

우선순위는 다음과 같습니다.

1. `ASIDE_PANEL_STATE_DIR`
2. `SLACK_BUTTONS_STATE_DIR`(문서화된 폴백)
3. `XDG_STATE_HOME/aside-kit-slack`
4. `LOCALAPPDATA/aside-kit-slack`
5. `~/.local/state/aside-kit-slack`

실제 해석 결과는 다음 명령으로 확인할 수 있습니다.

```bash
node cli/slack.mjs state-dir
```

## Aside 다크 테마

Slack 데스크톱 사용자 지정 테마(Preferences → Themes → Create a custom theme)에 아래 4색 문자열을 붙여 넣으면 Aside 다크 톤에 맞출 수 있습니다(선택색 `#0069A8`은 흰 글자 대비 5.86:1로 WCAG AA를 충족합니다. Slack 커스텀 테마는 데스크톱 개인 설정이며 모바일 앱에서는 워크스페이스 이름과 봇 아이콘만 공유됩니다).

```text
#171717,#0069A8,#00C950,#FB2C36
```

## 검증 범위

자가 테스트는 manifest와 아이콘, 출력 규격, shell script 구문, dry-run payload, 명령 훅 인자와 stdin, WebSocket 4 MB 제한, reconnect backoff, queue rotation, 소유자 fail-closed 동작, 카드 전달과 `/routines`, CLI의 멈춤 latch과 일회용 요청 기록, CLI와 라이브러리의 규칙 일치(`order/output-cases.json`)를 확인합니다.
