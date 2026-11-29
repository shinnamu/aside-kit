# aside-kit `pulse/`

[English README](./README.en.md)

macOS + Aside Browser 전용입니다.

`pulse/`(내부 이름 Pulse)는 `aside-kit`의 내부 부품으로, 이 Mac이 Aside 작업을 위해 깨어 있게 유지되고 있는지를 브라우저 도구 막대의 작은 상태 점으로 보여 주는 로컬 부품입니다. 팝업에서는 로컬 Aside 루틴 목록과 Awake/Sleep 토글을 제공합니다.

이 패키지는 Aside 팀이 만들거나 지원하는 공식 패키지가 아닌 비공식 커뮤니티 키트입니다. Aside 팀과 제휴하거나 보증 관계에 있지 않습니다.

## 구성

- `extension/`: 압축해제된 Manifest V3 브라우저 확장
- `daemon/`: `127.0.0.1:24719`에만 묶이는 loopback Node.js 데몬
- `native-host/aside-pulse-host.mjs`: Node.js Native Messaging host이며 Xcode나 Swift 컴파일이 필요 없습니다.
- `contracts/`: 공통 식별자, endpoint, 상태 파일, part catalog
- `lib/contract.mjs`: 같은 계약을 코드로 옮긴 것이며 `aside-kit/pulse/contract`로 내놓습니다.
- `install.sh`: Native Messaging manifest installer입니다. 설치 시점에 찾은 Node 실행 파일을 사용하는 작은 launcher를 만듭니다.

요구 사항은 macOS, Node.js 20 이상, Aside Browser입니다. 외부 npm dependency가 없습니다.

## 설치 전 1분 검증

launchd plist를 설치하거나 Native Messaging host를 실제로 등록하기 전에 로컬 검증부터 실행해 주세요.

```bash
node test.mjs
./install.sh --ext-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --dry-run
```

저장소 루트에서는 다음처럼 실행할 수 있습니다.

```bash
npm run test:pulse
pulse/install.sh --ext-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --dry-run
```

`--dry-run`은 생성될 launcher, Native Messaging manifest, launchd plist를 출력만 하고 파일을 쓰지 않습니다.

## 설치

1. Aside Browser의 확장 관리 페이지를 엽니다.
2. 개발자 모드를 켭니다.
3. **압축해제된 확장 프로그램을 로드합니다**를 선택하고 이 패키지의 `extension/` 디렉터리를 고릅니다.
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

브라우저 도구 막대 점은 Aside가 실행 중이고 Mac이 깨어 있게 유지될 때 초록색으로 표시됩니다. 팝업에서 상태(`Active` / `Active · Dimmed` / `Aside off` / `Sleep`), 모드(`Awake on close` / `Awake while open` / `Sleep`), 전원(`Plugged in` / `Battery N% · H:MM`), 루틴, Awake/Sleep 스위치를 볼 수 있습니다.

## Awake/Sleep 동작과 전원 표시

기본 드라이버는 암호나 sudo를 사용하지 않습니다.

- Awake: `/usr/bin/caffeinate -di`를 백그라운드에서 시작하고 PID를 `~/.local/state/aside-pulse/caffeinate.pid`에 기록합니다. 이 기본 모드는 덮개가 열려 있을 때 잠자기만 막으므로 팝업 Mode에 정직하게 `Awake while open`으로 표시됩니다.
- Sleep: 기록된 PID만 종료하고 PID 파일을 지웁니다.
- 상태는 `/usr/bin/pmset -g`, `/usr/bin/pmset -g batt`, 패키지가 관리하는 `caffeinate` 프로세스를 함께 읽습니다. `pmset`의 `SleepDisabled=1`이 실제로 켜진 경우에만 `Awake on close`로 표시됩니다.
- 전원(Power) 줄은 `pmset -g batt`에서 읽은 AC 전원(`Plugged in`) 또는 배터리 잔량과 남은 시간(`Battery 65% · 4:31`)을 보여 줍니다.
- 선택적으로 사용자 정의 workmode 도구가 상태 디렉터리에 `dimmed.json`(`{"dimmed": true}`)을 쓰면 팝업 Status가 `Active · Dimmed`로 표시되어, 배터리 유휴 밝기 0 상태와 실제 잠금 상태를 구분할 수 있습니다.
- 스냅샷의 `slackConnected`는 Slack API를 호출하지 않는 로컬 휴리스틱입니다. `~/.aside/u/0/remote-control.json` 파일이 존재하는지로 연결을 추정하므로 실제 Slack 연결 상태와 다를 수 있습니다.

다른 실행 파일에 제어를 위임하려면 다음을 설정합니다.

```bash
export ASIDE_WORKMODE_CMD=/path/to/executable
```

그 실행 파일은 `<executable> awake` 또는 `<executable> sleep` 형태로 호출됩니다.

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
node native-host/aside-pulse-host.mjs status
node native-host/aside-pulse-host.mjs routines
node native-host/aside-pulse-host.mjs workmode
node native-host/aside-pulse-host.mjs workmode awake
node native-host/aside-pulse-host.mjs workmode sleep
```

인자가 없으면 브라우저 Native Messaging protocol을 사용합니다. 4바이트 little-endian length header 뒤에 UTF-8 JSON이 옵니다. 가능하면 데몬에 proxy하고, 데몬이 없으면 로컬 측정과 제어로 fallback합니다.

유용한 환경변수:

- `ASIDE_PULSE_STATE_DIR`: 상태 디렉터리 override
- `ASIDE_PULSE_DAEMON_PORT`: 데몬 포트 override
- `ASIDE_PULSE_ROUTINES_DB`: 루틴 데이터베이스 경로 override
- `ASIDE_PULSE_NO_DAEMON=1`: Native host가 로컬 fallback만 사용하게 함
- `ASIDE_PULSE_DIMMED_PATH`: 선택적 `dimmed.json` 경로 override
- `ASIDE_WORKMODE_CMD`: 사용자 정의 Awake/Sleep 실행 파일

## 다른 UI를 위한 1비트 계약

신호는 정확히 1비트입니다. `lit`은 불리언이고, 각 모드(`aside_awake`, `agent_working`)에는 켜짐 또는 꺼짐 옵션이 하나씩 있습니다. 트레이 아이콘, 상태 표시줄, 웹 페이지, Chrome 확장, 워커도 같은 신호를 보여 줄 수 있습니다. `pulse/lib/contract.mjs`에는 Node 내장 모듈 import가 하나도 없고 값은 얼린 상수 `PULSE_CONTRACT`로 들어 있어서 브라우저에서 바로 불러올 수 있습니다.

```js
import { validateSignal, validateSnapshot, isStale } from "aside-kit/pulse/contract";

const snapshot = await (await fetch("http://127.0.0.1:24719/v1/snapshot", { headers: { authorization: `Bearer ${token}` } })).json();
const { ok, errors } = validateSnapshot(snapshot);
const showLit = snapshot.lit && !isStale(snapshot);   // 낡았으면 모름이지 켜짐이 아닙니다
```

두 층으로 나뉩니다.

- `validateSignal(signal)`은 핵심 필드(`ok`, `mode`, `lit`, `headline`, `measuredAt`, `options`, 선택 `measuredAtMs`)만 봅니다. 모르는 키는 허용하므로, macOS 사실(`pmset`, 번들 ID)을 지어내지 않고도 다른 구현이 계약을 말할 수 있습니다.
- `validateSnapshot(snapshot)`은 `validateSignal`에 참조 데몬의 필드(`facts`, `identity`, `workmode`, `parts` 등)를 더해 `GET /v1/snapshot` 본문을 검사합니다. 여기서도 모르는 키는 허용합니다.

둘 다 `{ ok, errors: [{ path, message }] }`를 돌려주며 잘못된 값에도 예외를 던지지 않습니다.

`measuredAt`은 날짜 없는 `HH:MM`이라 어제의 "켜짐"과 방금 잰 "켜짐"을 구별하지 못합니다. 그래서 데몬은 스냅샷에 에포크 밀리초 `measuredAtMs`를 더했고(추가 필드라 기존 소비자는 깨지지 않습니다), `isStale(snapshot, { now, maxAgeMs })`(기본 120000ms)는 `measuredAtMs`가 없거나 오래됐거나 미래에 있으면 낡았다고 답합니다. 1비트에 "모름"을 더한 것이 정직한 계약입니다.

`loadContracts`와 열거 상수는 공개하지 않습니다. 로컬 DB 경로, 포트, 상태 폴더는 참조 데몬의 사정이지 계약이 아닙니다. 테스트는 `PULSE_CONTRACT`가 `identity.json`, `parts.json`과 같은지, `schema.md`의 예시 snapshot이 검증을 통과하는지 확인하므로 문서와 코드가 조용히 어긋날 수 없습니다.

## 검증

```bash
node test.mjs
```

자가 테스트는 확장 manifest와 asset, daemon 동작, native-message framing, proxy/fallback 왕복, shell syntax, install dry-run과 실제 설치 fixture, 개인정보와 로컬 절대경로 잔존 여부를 확인합니다.
