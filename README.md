# IoTSBC

3축(상단 블라인드 · 하단 프레임 · 하단 블라인드) 스마트 블라인드 제어 시스템의 앱·펌웨어 모노레포.

| 대상 | 소스 | 런타임 |
| --- | --- | --- |
| 모바일 앱 | `IoTSBCApp/` | Expo SDK 54, React Native 0.81.5 (New Architecture), TypeScript |
| 상단 본체 | `main.py` | Raspberry Pi 5, Debian 13, Python 3.13 |
| 하단 본체 | `lower_body.py` → 보드에는 `/main.py`로 배포 | Arduino Nano ESP32, MicroPython 1.29.0 |
| 리모컨 | `remote_control_v4.ino` | Arduino Nano ESP32, arduino-esp32 2.0.18-arduino.5 |
| 상·하단 공용 | `motion_safety.py`, `motion_config.json` | 두 보드에 동일 버전 배포 |

- [아키텍처](#아키텍처)
- [앱 빌드](#앱-빌드)
- [앱 구조](#앱-구조)
- [상단 펌웨어](#상단-펌웨어-mainpy)
- [하단 펌웨어](#하단-펌웨어-lower_bodypy)
- [리모컨](#리모컨-remote_control_v4ino)
- [프로토콜 변경 시 동기화 지점](#프로토콜-변경-시-동기화-지점)
- [알려진 이슈](#알려진-이슈)
- [문서](#문서)

## 아키텍처

```mermaid
flowchart LR
    APP["App<br/>(BLE Central)"] <-->|"GATT FFE0"| PI["main.py<br/>(BLE Peripheral)"]
    RC["Remote"] -->|"433.92 MHz OOK, 단방향"| PI
    PI <-->|"XBee S2C, UART 9600"| NANO["lower_body.py"]
    PI -->|"TB6612 A/B"| M1["상단 블라인드 · 프레임"]
    NANO -->|"TB6612 C"| M2["하단 블라인드"]
```

- **상단이 단일 진실 공급원(SSOT)이다.** 위치·프리셋·스케줄은 상단 `state.json`에 저장된다. 앱의 AsyncStorage는 캐시이며, 연결 시 상단 목록으로 덮어쓴다. 상단에 반영되지 않은 스케줄 편집만 예외로, 재연결 때 앱이 다시 보낸다.
- **스케줄은 상단이 실행한다.** RTC가 없어 프로세스가 시작될 때마다 앱에서 시각(`0x20`)을 받아야 하고, 그전에는 실행되지 않는다. 예정 시각 후 120초까지 소급 실행한다.
- BLE와 RF 명령은 모두 `handle_command(cmd_id, val, source)`로 들어간다. 스케줄과 프리셋 저장은 이를 거치지 않고 `mark_motion_command()`로 명령 순번을 갱신한 뒤 `_apply_positions_direct()` 경로로 바로 구동한다.
- 원점 센서가 없다. 절대 위치는 저장된 카운트에 의존하고, 어긋나면 앱의 위치 오차 보정으로 재등록한다.

### 좌표계

내부(raw), BLE, 화면 표시의 기준이 서로 다르다. 위치 관련 버그는 대부분 여기서 나온다.

| 좌표 | 기준 | 사용처 |
| --- | --- | --- |
| raw | 창 전체 높이 H의 % | `state.json`의 `positions`, RF, 상단↔하단 |
| app (U, F, L) | 가용 이동 범위 `K = H − D − 2S`의 % | BLE 명령, FFE3, 프리셋 |
| 표시 | 상단 `U / F`, 하단 `L / (100 − F)` | 앱 UI |

H = `height_mm`, D = `lower_body_height_mm`, S = `safety_gap_mm`. 0은 모든 축에서 맨 위(완전히 감김)이고, 유효 영역은 `0 ≤ U ≤ F`, `0 ≤ L ≤ 100 − F`다.
변환은 상단의 `app_to_raw_position()`, `raw_to_app_position()`, `app_position_byte()`에서만 한다. 표시 비율은 화면별로 계산하므로, 바꾸려면 `ControlScreen`, `PresetScreen`, `PresetCard`, `VisualBlindPreview`를 함께 확인한다.

## 앱 빌드

### 요구 버전

| 도구 | 버전 | 근거 |
| --- | --- | --- |
| Node.js | ≥ 22.11.0 | `package.json` engines, CI는 22 |
| JDK | 21 (Temurin) | CI와 릴리스 APK 빌드 환경 |
| Android SDK / Build-Tools | 36 / 36.0.0 | RN 0.81.5 버전 카탈로그 |
| NDK | 27.1.12297006 | 상동, 프로젝트에서 별도로 지정하지 않음 |
| Xcode | 26.3 | `ios-build.yml`에 고정 |

최소 지원 OS는 Android 7.0(API 24), iOS 15.1이다.

### 명령

```bash
cd IoTSBCApp
npm ci                      # postinstall에서 patch-package 실행, 7개 모두 ✔ 확인
npx tsc --noEmit            # 타입 검사 (자동 테스트는 없음)

npm run android             # 개발 빌드, 실기기 필요
npx expo run:ios --device   # macOS, 서명 팀 설정 필요

# 릴리스 APK
npx expo prebuild --platform android --clean
cd android && ./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a
# → app/build/outputs/apk/release/app-release.apk
```

CI는 `workflow_dispatch` 수동 실행이며 아티팩트는 14일간 보관된다.

- `Build Android APK.yml`: arm64-v8a 릴리스 APK
- `ios-build.yml`: 서명 없는 IPA (SideStore/AltStore용)

빌드된 1.0.0은 [`release/`](release/README.md)에 있다.

### 주의 사항

- **CNG 구조다.** `android/`, `ios/`는 prebuild 산출물이라 커밋하지 않는다. 네이티브 설정은 `app.json`이나 config plugin으로 변경한다. 직접 수정하면 `--clean`에서 사라진다.
- **`patches/`를 제거하지 말 것.** 6개는 NDK 27에서 `c++_shared`가 링크되지 않는 문제를 각 모듈의 CMake에서 보정한다. `react-native+0.81.5`는 `graphicsConversions.h`의 `std::format`을 `snprintf`로 바꾼다. 해당 패키지의 버전을 올리면 패치도 다시 만들어야 한다. `npm audit fix`는 버전 고정을 깨므로 쓰지 않는다.
- **Windows에서는 짧은 경로에 클론한다.** 경로가 길거나 공백이 있으면 MAX_PATH 때문에 CMake/ninja가 불분명한 오류로 실패한다. 예: `C:\dev\IoTSBC`
- **릴리스 빌드가 debug keystore로 서명된다.** 템플릿 기본값 그대로다. 배포하려면 릴리스 키를 config plugin 등으로 적용해야 한다.
- 버전 문자열은 `app.json`의 `version`과 `SettingsScreen.tsx`에 따로 있다. `versionCode`와 `buildNumber`는 지정하지 않았다.
- `app.json`의 `name`을 바꾸면 iOS scheme도 바뀌므로 `ios-build.yml`의 `SCHEME_NAME`을 맞춘다.
- 웹과 Expo Go에서는 `MockBluetoothDataManager`로 대체되어 연결이 필요한 탭에 들어갈 수 없다.

## 앱 구조

```text
src/
├─ context/BlindContext.tsx     전역 상태(useReducer), 장치 동기화, 화면에 노출하는 모든 동작
├─ services/bleManager.ts       스캔·재연결·명령 큐·청크 프레이밍 (싱글턴, 웹은 Mock)
├─ navigation/AppNavigator.tsx  탭 + 보정 스택, 미연결·저장 중 진입 차단
├─ screens/                     Home, Control, Preset, Schedule, Settings, Calibration
├─ components/                  VisualBlindControl(3D 드래그), VisualBlindPreview, WheelPicker 등
└─ styles/theme.ts              라이트/다크 팔레트, spacing, typography
```

호출 방향은 `screens → useBlind() → bleManager`다. 화면에서 `bleManager`를 직접 호출하면 낙관적 갱신과 동기화 처리를 우회하게 된다.

수정 전에 알아야 할 동작:

- **명령 큐** (`sendCommand`): 위치 명령(`0x01`~`0x04`)은 같은 축이 대기 중이면 최신 값으로 합친다. STOP은 큐를 비우고 맨 앞으로 간다. 방향·프리셋 명령은 합치지 않는다.
- **위치 동기화**: FFE3 실측값으로 갱신하되, 방금 조작한 축은 `LIVE_SYNC_GRACE_MS`(2초) 동안 덮어쓰지 않는다. 홈 미리보기는 항상 실측값을 쓴다.
- **스케줄 동기화**: 전체 목록 교체 방식이다. 로컬 편집 세대와 반영 완료 세대가 다르면 상단의 Notify를 무시해 이전 상태로 되돌아가는 것을 막는다. 편집 항목에는 `revision: Date.now()`가 붙는다.
- **프리셋 저장**: 앱은 `{"op":"save"}`를 한 번 보내고, 이동·정지 확인·저장은 상단이 끝까지 처리한다. 연결이 끊겨도 진행되며 재연결 후 `saveResult.req`로 결과를 맞춘다.
- **정지** (`stopAll`): 쓰기 응답이 없으면 300 ms 간격으로 최대 3회 보내고, 모두 실패하면 경고를 띄운다.
- **연결**: 이름 또는 서비스 UUID로 찾은 뒤 FFE1과 FFE4가 모두 있는지 검증한다. 연결부터 검증까지 15초로 제한한다. Android의 스캔 횟수 제한 때문에 스캔 간격을 8초 이상으로 유지한다.

## 상단 펌웨어 (`main.py`)

### 스레드

| 스레드 | 역할 |
| --- | --- |
| 메인 | BlueZ GATT 서버 (bluezero, GLib 루프) |
| `motor_loop` | 10 ms 제어 루프, 1초 주기 위치 Notify와 설정 파일 감시, 5초 주기 저장 |
| `xbee_recv_loop` / `heartbeat_loop` | 하단 수신 / 0.5초 생존 신호와 재동기화 |
| `collision_loop` | 프레임·하단 블라인드 간 이동 상한 협상 |
| `schedule_loop` | 1초 주기 스케줄 검사 |
| `rf_receive_loop` | CC1101 수신, rc-switch 프로토콜 1 디코딩 |

프리셋 저장, STOP 재전송, 높이 변경, 원점 등록은 요청마다 별도 스레드로 돈다.

### STOP과 동시성

- STOP은 `stop_epoch`를 올린다. `motor_lock`과 `state_lock`은 `_EpochLock`이라, 이전 epoch에서 시작한 명령이 락을 잡으려 하면 `_Superseded`로 취소된다. 명령 처리 코드에서 이 예외를 삼키면 STOP 이후 재구동될 수 있다.
- `command_epoch`는 새 이동 명령마다 증가하고, 진행 중인 프리셋 저장의 취소 판정에 쓰인다.
- `CMD_STOP`은 하단의 정지 보고가 올 때까지 0.3초 간격(최대 30초)으로 재전송한다. 축별 `DIR_STOP`은 1회만 보낸다.
- 중첩 락은 기존 코드의 `motor_lock → state_lock`, `link_lock → state_lock` 순서를 따른다.

### 구동 차단 조건

`handle_command()`는 다음 상태에서 이동을 거부하고 사유를 로그로 남긴다.

| 로그 | 조건 |
| --- | --- |
| `[CONFIG]` | `motion_config.json` 누락·오류 |
| `[LOWER_SYNC_PENDING]` | 하단 동기화 미완료 (`link_ready == False`) |
| `[LOCAL_REFERENCE_MISSING]` | 기준 위치 미등록 |
| `[LOCAL_FAULT]` | 모터 또는 RF 스레드 예외. 프로세스를 재시작해야 해제된다 |

### 배포

```bash
sudo systemctl stop capstone.service
cd /home/iot/Downloads
sudo cp -p main.py motion_safety.py motion_config.json state.json <백업 경로>/
# main.py 교체
sudo systemctl start capstone.service
sudo journalctl -u capstone.service -f      # [LOWER_SYNC_READY] 확인
```

신규 설치는 [`requirements/raspberry-pi/`](requirements/raspberry-pi/requirements.txt)를 따른다. `capstone.service`는 인계 기록으로 재구성한 예시이므로, 실기기에 있는 유닛 파일을 우선한다.

| 옵션 / 환경 변수 | 용도 |
| --- | --- |
| `--rf-check` | 모터 초기화 없이 RF 수신만 확인 |
| `--local-only` | 하단 없이 상단·프레임만 구동 |
| `--initialize-home` | 현재 위치를 원점으로 등록. 최초 설치 때만 사용하고 서비스 유닛에는 넣지 않는다 |
| `IOTSBC_XBEE_PORT` | 기본값 `/dev/ttyAMA0` |
| `IOTSBC_XBEE_AT_RESET=1` | 시작 시 XBee AT 리셋 |

### 상태와 설정 파일

- `state.json`: 임시 파일에 쓰고 fsync 후 교체한다. 저장소에 없는 장치별 데이터이므로 반드시 백업한다. 설치값이 바뀌면 `_rebase_saved_state()`가 위치를 다시 계산하고, 변환할 수 없으면 덮어쓰지 않고 구동을 막는다.
- `motion_config.json`: 저장소 값은 예시다. **설치된 장치의 실측값을 덮어쓰지 않는다.** 상단이 1초 주기로 변경을 감지하고 동기화할 때 하단에도 적용한다. `H > D + 2S`를 만족해야 한다.

속도는 `POSITION_FAST_SPEED`(위치 이동), `MANUAL_MOTOR_SPEED`(방향 이동), `POSITION_SLOW_SPEED`(보정)로 조정하며 0~1 범위다. 핀은 `MOTOR_*`, `HALL_*`, `RF_*_PIN` 상수에 있다.

## 하단 펌웨어 (`lower_body.py`)

- `query → hello → apply → ack` 순서로 세션, 좌표계 ID, 기준 카운트를 맞춘 뒤 `state`를 주고받는다. 프레임은 JSON + CRC16이고 `motion_safety.py`의 `pack_sync()`, `unpack_sync()`가 처리한다.
- 상단 수신이 5초간 끊기면 워치독이 구동을 차단한다.
- 새 명령은 `XBeeComm.valid()`에 ID와 값 범위를 등록해야 한다. 등록되지 않은 프레임은 파서가 버린다.
- `LowerBodyController`가 `_MotionController`의 주요 메서드를 재정의한다. 동작을 바꿀 때는 `LowerBodyController` 쪽을 먼저 확인한다.
- 속도는 `MOTOR_MAX_DUTY`(0~1023), 보정 속도는 `CALIBRATION_MOTOR_DUTY`다.

배포할 때는 `lower_body.py`를 보드 루트에 `main.py`로 저장하고 `motion_safety.py`, `motion_config.json`을 함께 둔다. 보드의 `boot.py`는 저장소에 없으므로 먼저 백업한다. 업로드에는 Arduino Lab for MicroPython을 사용했다.

## 리모컨 (`remote_control_v4.ino`)

- 라이브러리: Keypad 3.1.1, rc-switch 2.6.4
- 보드 옵션: Arduino Nano ESP32, Pin Numbering은 **By Arduino pin (default)**
- 패킷: 24비트 `[0xF0][CMD][VALUE]`, 프로토콜 1, 350 µs, 4회 반복
- 400 ms 미만은 토글(`0x03`/`0x04`), 이상은 누르는 동안 이동하고 놓으면 `DIR_STOP`

하단 본체와 같은 보드이므로 업로드 대상 포트를 확인한다.

## 프로토콜 변경 시 동기화 지점

버전 협상이 없으므로 아래 항목은 양쪽을 함께 배포해야 한다. 패킷 형식은 [BLE_Protocol_Spec.md](BLE_Protocol_Spec.md)와 [PROJECT_PREC.md](PROJECT_PREC.md) 3절을 기준으로 한다.

| 항목 | 위치 |
| --- | --- |
| GATT UUID, `MSG_*` | `main.py`, `bleManager.ts` |
| 명령 ID | `main.py`, `BlindContext.tsx`의 `CMD`, `bleManager.ts`(STOP·합치기 대상), `lower_body.py`, `remote_control_v4.ino` |
| 광고 이름 `IoTSBC` | `main.py`의 `local_name`, `bleManager.ts`, `BlindContext.tsx` |
| 상·하단 동기화 프레임 | 양쪽 보드의 `motion_safety.py` |
| 프리셋 슬롯 수 | `main.py`의 `MAX_PRESETS`와 `encode_presets_payload()`, `bleManager.ts` 파서, `defaultPresets`, 리모컨 키 배치 |

구현할 때 주의할 점:

- **이동 명령을 추가하면 `handle_command()`의 `motion` 조건에도 넣는다.** 빠뜨리면 위의 구동 차단 검사를 건너뛴다.
- **Write와 Notify의 메시지 타입 값을 겹치지 않게 한다.** BlueZ가 Write 값을 구독 중인 클라이언트에 그대로 되돌려 보내므로, 값이 같으면 앱이 자신의 요청을 응답으로 처리한다.
- **가변 길이 데이터는 기존 START/CHUNK/END 프레이밍을 쓴다.** Notify는 MTU를 넘으면 잘린다.

## 알려진 이슈

### 안전

| 이슈 | 위치 |
| --- | --- |
| 리모컨에서 다른 키를 누른 채 정지(`0`)를 누르면 전송되지 않는다. `getKey()`가 단일 키만 처리하기 때문이며, `getKeys()`로 바꿔야 한다. | `remote_control_v4.ino` `loop()` |
| 하단 블라인드가 올라가는 중에 프레임을 수동으로 내리면, 프레임이 한계에서 정지하지 않고 대기 상태로 남아 나중에 다시 하강할 수 있다. 시뮬레이션에서 확인했고 실기는 미확인이다. STOP을 보내면 해제된다. | `main.py` `_frame_waits_for_blind()` |
| `local_fault`가 발생해도 프로세스는 종료되지 않아 systemd의 `Restart=on-failure`가 동작하지 않는다. 하단도 예외가 나면 `main()`을 빠져나가 전원을 다시 켜야 한다. | `main.py` `motor_loop()`, `lower_body.py` `main()` |

### 위치 정확도

- 상단·프레임 위치는 5초 간격과 STOP 시점에 저장한다. 이동 중이나 도착 직후 전원이 꺼지면 위치가 어긋날 수 있다.
- 엔코더는 A상만 세고 방향은 명령으로 정한다. 방향 전환 때의 관성 펄스가 반대로 집계될 수 있다.
- 하단 위치 명령이 raw 정수 %라서 app 좌표 기준 약 ±1% 오차가 있다.

### 기타

- `calibration.py`는 `lower_body.py`에서 없어진 `POSITION_SLOW_ZONE`, `POSITION_SLOW_DUTY`를 요구해 실행되지 않는다.
- 위치가 저장되지 않은 프리셋도 스케줄에서 선택할 수 있다. 상단은 로그만 남기고 실행하지 않는다.
- 배선도의 상단 UART TX/RX가 기존 실물 기록과 반대다. 결선 전에 [PROJECT_PREC.md](PROJECT_PREC.md) 3절을 확인한다.
- 리모컨 부팅 로그는 `v3`로 출력되지만 코드는 v4다.

## 문서

| 문서 | 내용 |
| --- | --- |
| [PROJECT_PREC.md](PROJECT_PREC.md) | 시스템 명세, XBee 프레임, 핀 배치 |
| [BLE_Protocol_Spec.md](BLE_Protocol_Spec.md) | GATT 규격 |
| [requirements/README.md](requirements/README.md) | 장치별 환경, 백업·복구, systemd 설정 |
| [USER_MANUAL.md](USER_MANUAL.md), [remote_User_Manual.md](remote_User_Manual.md) | 사용자 매뉴얼 |
| [상단·하단·리모컨 배선도.pptx](상단·하단·리모컨%20배선도.pptx) | 배선도 |
| [리모컨모델링/](리모컨모델링/README.md) | 리모컨 케이스 CAD, STL/3MF |