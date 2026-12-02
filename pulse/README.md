# aside-kit `pulse/`

[English README](./README.en.md)

macOS + Aside Browser 전용입니다.

`pulse/`(내부 이름 Pulse)는 `aside-kit`의 내부 부품으로, 이 Mac이 Aside 작업을 위해 깨어 있게 유지되고 있는지를 브라우저 도구 막대의 작은 상태 점으로 보여 주는 로컬 부품입니다. 팝업에서는 로컬 Aside 루틴 목록과 Awake/Sleep 토글을 제공합니다. 사람이 보는 표면(브라우저 확장)은 `panel/extension/`에 있고, 이 폴더는 보이지 않는 배선(계약, 데몬, 호스트, 설치기)입니다.

이 패키지는 Aside 팀이 만들거나 지원하는 공식 패키지가 아닌 비공식 커뮤니티 키트입니다. Aside 팀과 제휴하거나 보증 관계에 있지 않습니다.

## 구성

- `contract.mjs`: 공통 계약을 코드로 옮긴 것이며 `aside-kit/pulse/contract`로 내놓습니다. Node 내장 모듈 import가 하나도 없습니다.
- `contract/`: 공통 식별자(`identity.json`), part catalog(`parts.json`), 스키마 문서(`schema.md`)
- `daemon/`: `127.0.0.1:24719`에만 묶이는 loopback Node.js 데몬. `daemon/sessions.mjs`의 `createSessions`가 세션 상태(idle/working/blocked)를 읽는 통합 지점입니다.
- `host.mjs`: Node.js Native Messaging host입니다.
- `daemon/macos.swift`: 단일 파일 macOS 선택 헬퍼입니다. `install.sh`가 macOS에서 `swiftc`를 찾으면 `$STATE_DIR/pulse-macos`로만 컴파일하며, 바이너리는 저장소에 커밋하지 않습니다. `swiftc`가 없거나 macOS가 아니면 Node fallback으로 동작합니다.
- `install.sh`: Native Messaging manifest installer입니다. 설치 시점에 찾은 Node 실행 파일을 사용하는 작은 launcher를 만듭니다.
- `../panel/extension/`: 압축해제된 Manifest V3 브라우저 확장입니다.

요구 사항은 macOS, Node.js 20 이상, Aside Browser입니다. 외부 npm dependency가 없습니다.

## 설치 전 1분 검증

launchd plist를 설치하거나 Native Messaging host를 실제로 등록하기 전에 로컬 검증부터 실행해 주세요. 저장소 루트에서 실행합니다.

```bash
npm run test:pulse
pulse/install.sh --ext-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --dry-run
```

`--dry-run`은 생성될 launcher, Native Messaging manifest, launchd plist를 출력만 하고 파일을 쓰지 않습니다.

## 설치

1. Aside Browser의 확장 관리 페이지를 엽니다.
2. 개발자 모드를 켭니다.
3. **압축해제된 확장 프로그램을 로드합니다**를 선택하고 `panel/extension/` 디렉터리를 고릅니다.
4. 생성된 32자리 확장 ID를 복사합니다.
5. Native Messaging host manifest를 설치합니다.

```bash
./install.sh --ext-id <32자리_확장_ID>
```

6. 로컬 데몬을 실행합니다.

```bash
node daemon/server.mjs
```

확장을 사용하는 동안 데몬을 계속 실행해 두어야 합니다. `install.sh`는 같은 Node 실행 파일을 사용하는 `com.asidepulse.daemon.plist`를 이 디렉터리에 생성합니다. 이 파일을 launchd에 등록하기 전에 내용을 직접 검토해 주세요.

브라우저 도구 막대 점은 Pulse 끊김 또는 Aside Daemon 꺼짐(빨강), Sleep(회색), 오프라인/저전력 경고(주황), 정상 Awake(초록)를 8pt 채워진 원으로 표시합니다. 팝업은 `Keep Mac awake`, 전원, Personal Hotspot, 루틴, 설정을 보여 주며 스위치는 실제 Mac awake 상태를 반영합니다.

### 확장 사용자 슬롯

`panel/extension/custom.css`와 `panel/extension/custom.js`는 손으로 고치도록 열어 둔 사용자 슬롯입니다. 코어 파일 뒤에 로드되고, 매 렌더 뒤에 `aside-pulse:render` 이벤트가 `window`에 발행되므로 사용자 코드가 다시 적용될 수 있습니다. 이 두 파일만 주석을 달 수 있습니다.

## Awake/Sleep 동작과 전원 표시

기본 드라이버는 macOS 전원 스택 전체를 다룹니다.

- Awake: passwordless sudoers 규칙이 있으면 `sudo -n /usr/bin/pmset -a disablesleep 1`을 적용하고 `/usr/bin/caffeinate -d`를 시작합니다. 이 조합은 덮개를 닫아도 시스템이 자지 않게 하면서 디스플레이 idle sleep과 화면 보호기만 막습니다. sudoers 규칙이 없으면 `/usr/bin/caffeinate -di` fallback을 사용하며, 이 경우 팝업은 정직하게 `While the lid is open` 범위로 표시합니다.
- Sleep: `sudo -n /usr/bin/pmset -a disablesleep 0`을 복원하고, 패키지가 기록한 caffeinate PID만 종료하며, dimmed 상태면 밝기를 복원합니다. 사용자의 `displaysleep` 값이나 Lock Screen 암호 설정은 절대 바꾸지 않습니다.
- 선택적 `pulse-macos` 헬퍼는 `pmset -g custom`의 `displaysleep` 분 값을 존중해 사용자가 정한 idle 시각에 도달하면 화면 밝기만 낮춥니다. 수동 화면 잠금(`Ctrl+Cmd+Q`, 전원 버튼, Hot Corner)은 macOS assertion으로 막을 수 없습니다.
- 배터리 자동 Sleep은 설정값 경계에서 동작합니다. 예를 들어 20%이면 배터리 25% 이하에서 `Sleeping soon` 경고를 보여 주고 20% 이하에서 자동으로 Sleep으로 바꿉니다. `Off`이면 자동 Sleep은 하지 않고 5% 이하에서만 `Low battery` 경고를 보여 줍니다. AC 전원에서는 경고가 즉시 꺼집니다.
- 상태는 `/usr/bin/pmset -g`, `/usr/bin/pmset -g batt`, 패키지가 관리하는 `caffeinate` 프로세스, 독립 실행형 `Aside Daemon` 프로세스, 인터넷 reachability를 함께 읽습니다.
- 전원(Power) 줄은 AC 전원(`Plugged in · 80%` 또는 `Fully charged`) 또는 배터리 잔량(`Battery 68%`)을 보여 줍니다.
- 스냅샷의 `slackConnected`는 Slack API를 호출하지 않는 로컬 휴리스틱입니다. `~/.aside/u/0/remote-control.json` 파일이 존재하는지로 연결을 추정하므로 실제 Slack 연결 상태와 다를 수 있습니다.

`sudoers` 규칙은 `/usr/bin/pmset -a disablesleep 0`과 `/usr/bin/pmset -a disablesleep 1` 두 명령만 허용합니다. 설치와 제거는 다음과 같이 실행합니다.

```bash
./install.sh --install-power
./install.sh --uninstall
```

`--uninstall`은 `pmset -a disablesleep 0`을 복원하고 설치된 artifact를 제거합니다.

다른 실행 파일에 제어를 위임하려면 다음을 설정합니다.

```bash
export ASIDE_AWAKE_CMD=/path/to/executable
```

그 실행 파일은 `<executable> awake` 또는 `<executable> sleep` 형태로 호출됩니다.

## 에이전트 세션 상태(1비트, 상태만)

`agent_working` 모드는 세션 디렉터리에서 읽습니다. `ASIDE_PULSE_SESSION_DIRS`에 경로 구분자로 나눈 디렉터리 목록을 설정하면, 각 디렉터리의 `<dir>/*.json`과 `<dir>/*/status.json`에서 `state` 필드(`idle`/`working`/`blocked`)만 읽습니다. 3분보다 오래된 파일, 읽을 수 없거나 깨진 파일, 모르는 상태는 무시합니다. 집계는 blocked가 working보다, working이 idle보다 우선입니다. 반환은 정확히 `{ state, counts: { idle, working, blocked } }`뿐입니다. id, 제목, 도구 이름, 경로, 미리보기는 절대 실리지 않습니다. 신호는 상태이지 내용이 아닙니다.

## 루틴과 로컬 Aside DB 주의사항

루틴 데이터는 로컬 파일 `~/.aside/u/0/state.db`를 다음 명령 형태로 읽습니다.

```bash
sqlite3 -readonly -json
```

이 읽기는 로컬이고 읽기 전용이지만, Aside의 공개 API가 아닌 내부 SQLite 스키마를 사용하는 비공식 방법입니다. Aside가 내부 DB 스키마를 바꾸면 예고 없이 깨질 수 있습니다. 루틴 이름과 프롬프트는 사용자 본인의 로컬 데이터이므로 팝업 안에서 별도로 마스킹하지 않습니다.

테스트할 때는 `ASIDE_PULSE_ROUTINES_DB`로 데이터베이스 경로를 바꿀 수 있습니다. Slack 링크는 루틴 프롬프트에 이미 Slack archive URL이 있거나 `ASIDE_SLACK_WORKSPACE_URL`을 설정한 경우에만 붙습니다.

## CLI와 Native Messaging

host를 직접 실행할 수도 있습니다.

```bash
node host.mjs status
node host.mjs routines
node host.mjs awake
node host.mjs awake awake
node host.mjs awake sleep
```

인자가 없으면 브라우저 Native Messaging protocol을 사용합니다. 4바이트 little-endian length header 뒤에 UTF-8 JSON이 옵니다. 가능하면 데몬에 proxy하고, 데몬이 없으면 로컬 측정과 제어로 fallback합니다. host는 스냅샷을 돌려주기 전에 `isStale`을 적용하므로, 낡은 스냅샷은 켜짐이 아니라 꺼짐(모름)으로 돌아갑니다.

유용한 환경변수:

- `ASIDE_PULSE_STATE_DIR`: 상태 디렉터리 override
- `ASIDE_PULSE_SESSION_DIRS`: 세션 상태를 읽을 디렉터리(경로 구분자로 나열)
- `ASIDE_PULSE_DAEMON_PORT`: 데몬 포트 override
- `ASIDE_PULSE_ROUTINES_DB`: 루틴 데이터베이스 경로 override
- `ASIDE_PULSE_NO_DAEMON=1`: Native host가 로컬 fallback만 사용하게 함
- `ASIDE_PULSE_DIMMED_PATH`: 선택적 `dimmed.json` 경로 override
- `ASIDE_AWAKE_CMD`: 사용자 정의 Awake/Sleep 실행 파일

## 다른 UI를 위한 1비트 계약

신호는 정확히 1비트입니다. `lit`은 불리언이고, 각 모드(`aside_awake`, `agent_working`)에는 켜짐 또는 꺼짐 옵션이 하나씩 있습니다. 트레이 아이콘, 상태 표시줄, 웹 페이지, Chrome 확장, 워커도 같은 신호를 보여 줄 수 있습니다. `pulse/contract.mjs`에는 Node 내장 모듈 import가 하나도 없고 값은 얼린 상수 `PULSE_CONTRACT`로 들어 있어서 브라우저에서 바로 불러올 수 있습니다.

```js
import { validateSignal, validateSnapshot, isStale } from "aside-kit/pulse/contract";

const snapshot = await (await fetch("http://127.0.0.1:24719/v1/snapshot", { headers: { authorization: `Bearer ${token}` } })).json();
const { ok, errors } = validateSnapshot(snapshot);
const showLit = snapshot.lit && !isStale(snapshot);   // 낡았으면 모름이지 켜짐이 아닙니다
```

두 층으로 나뉩니다.

- `validateSignal(signal)`은 핵심 필드(`ok`, `mode`, `lit`, `headline`, `measuredAt`, `options`, 선택 `measuredAtMs`)만 봅니다. 모르는 키는 허용하므로, macOS 사실(`pmset`, 번들 ID)을 지어내지 않고도 다른 구현이 계약을 말할 수 있습니다.
- `validateSnapshot(snapshot)`은 `validateSignal`에 참조 데몬의 필드(`facts`, `identity`, `awake`, `parts` 등)를 더해 `GET /v1/snapshot` 본문을 검사합니다. 여기서도 모르는 키는 허용합니다.

둘 다 `{ ok, errors: [{ path, message }] }`를 돌려주며 잘못된 값에도 예외를 던지지 않습니다. 데몬이 내놓는 모든 스냅샷은 `validateSnapshot`을 통과하고, 테스트가 그것을 확인합니다.

`measuredAt`은 날짜 없는 `HH:MM`이라 어제의 "켜짐"과 방금 잰 "켜짐"을 구별하지 못합니다. 그래서 데몬은 스냅샷에 에포크 밀리초 `measuredAtMs`를 더했고(추가 필드라 기존 소비자는 깨지지 않습니다), `isStale(snapshot, { now, maxAgeMs })`(기본 120000ms)는 `measuredAtMs`가 없거나 오래됐거나 미래에 있으면 낡았다고 답합니다. 1비트에 "모름"을 더한 것이 정직한 계약입니다.

`loadContracts`와 열거 상수는 공개하지 않습니다. 로컬 DB 경로, 포트, 상태 폴더는 참조 데몬의 사정이지 계약이 아닙니다. 테스트는 `PULSE_CONTRACT`가 `identity.json`, `parts.json`과 같은지, `schema.md`의 예시 snapshot이 검증을 통과하는지 확인하므로 문서와 코드가 조용히 어긋날 수 없습니다.

## 검증

```bash
npm run test:pulse
```

자가 테스트는 확장 manifest와 asset, daemon 동작, 세션 상태 읽기, native-message framing, proxy/fallback 왕복, shell syntax, install dry-run과 실제 설치 fixture, 개인정보와 로컬 절대경로 잔존 여부를 확인합니다.
