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
- `prompt/slack-output-rules.ko.md`: 한국어 Slack 출력 규격입니다.
- `prompt/slack-output-rules.md`: 영어 Slack 출력 규격입니다.
- `scripts/slack-post.sh`: 표준 입력 본문을 Slack 글로 올립니다. `--dry-run`으로 네트워크 없이 payload를 확인할 수 있습니다.
- `scripts/slack-edit.sh`: 봇이 쓴 글을 같은 형식으로 고칩니다.
- `scripts/slack_cli.py`: post/edit/state-dir 구현체입니다. Python 표준 라이브러리만 사용합니다.
- `scripts/slack-feature.mjs`: Feature Lab plugin을 나열하고 켜고 끄는 로컬 CLI입니다.
- `lib/slack-buttons.mjs`: Socket Mode 상주 수신기입니다. 버튼, DM, slash command, modal submission을 받아 명령 훅이나 Feature Lab으로 전달합니다.
- `lib/slack-unbutton.mjs`: 사용자가 버튼 대신 글로 답했을 때 버튼 블록을 거둡니다.
- `lib/slack-stream.mjs`: Slack streaming reply와 구조화된 stream chunk helper입니다.
- `index.mjs`: 공개 부품을 선별해 다시 내놓는 대표 진입점입니다.
- `lib/output.mjs`: 순수 출력 규칙입니다. `**owner / task**` 머리말, 450자 최상위 한도, `===THREAD===` 분리를 다룹니다.
- `lib/render.mjs`: 선택지 버튼과 일회용 버튼 거두기를 위한 순수 Block Kit 부품입니다.
- `lib/gate.mjs`: 여러 에이전트를 위한 안전 부품입니다. response URL 허용 목록, 해시 사슬 기록, kill switch가 있습니다.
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

최상위 글은 보이는 글자 450자까지입니다(`SLACK_POST_MAX_ROOT`, 기본 450, markdown 링크 주소는 세지 않음). 넘으면 `slack-post.sh`가 종료 코드 2로 멈추고 `===THREAD===`로 나누라고 알려 줍니다. `--dry-run`도 같은 검사를 하며, `SLACK_POST_ALLOW_LONG=1`이면 한 번만 건너뜁니다.

최상위 글은 `**owner / task**` 한 줄과 빈 줄로 시작하고, `prompt/slack-output-rules.md`에 적힌 대로 `All set.`, `Handed off.`, `Waiting on <대상>.` 중 하나로 닫습니다. `REQUIRE_HEADER=1`이면 최상위 글이 `**owner / task**` 머리말로 시작해야 합니다(이전 `owner/desk kind YYYY-MM-DD` 형식도 계속 받습니다). 기본값은 검사하지 않음입니다.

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

actions 버튼이 필요한 메시지는 스트리밍 대신 `chat.postMessage`로 안전하게 폴백합니다. 모듈로 import하면 `streamReply`와 `streamStructuredChunks`를 직접 사용할 수 있습니다.

읽기 전용 Web API 메서드(`conversations.replies`, `conversations.history`, `conversations.info`, `users.info`, `auth.test`)는 쿼리 매개변수가 있는 HTTP GET으로 보냅니다. DM 스레드에서 CLI는 스트림을 `active` agent session 상태로 끝내고, `SLACK_SESSION_TITLE`이 있으면 세션 이름을 바꿉니다. DM에서는 `SLACK_OWNER_ID`가 스트림 수신자로 쓰입니다.

## 버튼 거두기

```bash
printf '원글 본문' | node lib/slack-unbutton.mjs C0123456789 1712345678.000100 '직접 답함'
```

본문을 stdin으로 주지 않으면 상태 디렉터리에 저장된 본문을 찾습니다. 없으면 `conversations.history` 읽기를 시도합니다.

수신기도 이 일을 스스로 합니다. 버튼이 남은 글의 스레드에 직접 글로 답하면 `autoUnbuttonOnReply`가 낡은 버튼을 한 번 거두고 `Replied in text "..." at 13:55` 같은 메모를 남긴 뒤 저장된 글을 `posts/done/`으로 옮깁니다.

## 공개 부품

바깥 코드는 뒤에 있는 파일이 아니라 선별된 하위 경로를 import해야 합니다. 저장소 루트의 `examples/minimal-bot.mjs`가 네트워크 없이 이 부품들을 실행해 보여 줍니다.

```js
import { validateOutput, splitThread } from "aside-kit/slack/output";
import { renderMessageBlocks, renderUnbuttonedReply } from "aside-kit/slack/render";
import { GET_METHODS, setAgentStatus, streamReply } from "aside-kit/slack/stream";
import { createKillSwitch, createTraceSink, verifyTrace } from "aside-kit/slack/gate";
```

- `output`: `parseHeader`, `formatHeader`, `parseClosing`, `validateOutput`, `splitThread`입니다. `validateOutput`은 `{ ok, errors, warnings, length, max }`를 돌려줍니다. 최상위 글 한도는 보이는 글자 450자(`SLACK_POST_MAX_ROOT` 또는 `{ maxRoot }`)이고, 링크 주소는 세지 않으며, `---` 구분선과 대시는 오류입니다. 한도를 넘으면 `===THREAD===`로 나누라고 알려 줍니다. `splitThread`는 `===THREAD===`로 나누고, `{ autoSplit: true }`이면 넘친 최상위 글을 문단 경계에서 자릅니다.
- `render`: `extractChoices`는 `추천은 N번:` 또는 `Recommendation: option N:` 줄 위의 번호 줄을 찾습니다. `renderChoiceButtons`와 `renderMessageBlocks`는 Block Kit을 만듭니다. `renderUnbuttonedReply`는 사람이 글로 답했을 때 버튼을 한 번만 거두고, 두 번째 호출은 아무것도 바꾸지 않습니다.
- `stream`: `GET_METHODS`는 `conversations.replies`, `conversations.history`, `conversations.info`, `users.info`, `auth.test`이며 `api()`는 이들을 쿼리 매개변수가 있는 HTTP GET으로 보냅니다. `setAgentStatus`는 `processing`, `active`, `suspended`, `closed`를 설정하고, `title`이 있으면 세션 이름을 바꾸며, 세션 API가 거절되면 `assistant.threads.setStatus`로 폴백합니다. `streamReply({ sessionStatus: "active", title })`는 스트림을 active 상태로 끝냅니다.
- `gate`: fail-closed 소유자 검사, `isValidResponseUrl` 허용 목록(`https://hooks.slack.com`), `boundUntrusted`, 해시 사슬 기록(`createTraceSink`, `verifyTrace`), `createKillSwitch`입니다. 전체 목록은 루트 README를 참고해 주세요.
- `receiver`: Socket Mode 수신기입니다. 이제 `eyes` 반응을 달지 않습니다. `SLACK_AGENT_SESSIONS=1`이면 assistant thread 상태 대신 agent session 상태로 진행을 보여 줍니다.

### Stop 버튼

수신기는 `agent_session_stopped` 이벤트를 듣습니다. 이 이벤트가 오면 kill switch를 멈추고, 실행 중인 `ON_ACTION_CMD` 훅을 `AbortSignal`로 중단하며, 수신기를 다시 시작할 때까지 이후 버튼과 DM 행동을 모두 거절합니다. Slack 앱 설정에서 이 이벤트를 구독해 주세요. 포함된 manifest는 기본으로 구독하지 않습니다. 이벤트에 행위자가 있으면 소유자여야 합니다.

### 기록 파일

`createTraceSink({ filePath })`는 항목마다 `seq`, `at`, `event`, `data`, `prevHash`, `hash`가 담긴 JSON 한 줄을 덧붙입니다. 토큰처럼 보이는 문자열은 해시 전에 가려집니다. `verifyTrace(lines)`는 `{ ok, brokenAt }`를 돌려줍니다. 가장 최근 항목이 지워진 것까지 잡으려면 `sink.head()`를 다른 곳에 보관했다가 `{ anchor }`로 넘겨 주세요.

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
