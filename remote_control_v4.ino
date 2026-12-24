/**
 * remote_control_v4.ino – RF433 리모컨
 * ==========================================================
 *
 * 변경사항
 * 1. 짧게 누름:
 *    - 기존 끝점(0%/100%) 이동 명령 대신 "수동 방향 토글" 명령 전송
 *    - 같은 방향이면 STOP, 반대 방향이면 방향 전환
 *
 * 2. 길게 누름(400ms 이상):
 *    - 기존 동작 그대로 유지
 *    - HOLD에서 DIR_UP/DIR_DOWN 전송
 *    - RELEASE에서 DIR_STOP 전송
 *
 * 3. BASIC/PRESET 모드 및 프리셋 기능 유지
 *
 * [키패드 레이아웃]
 *        상단     프레임   하단
 *   ┌─────┬─────┬─────┬─────┐
 *   │  1  │  2  │  3  │  P  │
 *   │상단↑│프레↑│하단↑│프리셋│
 *   ├─────┼─────┼─────┼─────┤
 *   │  4  │  5  │  6  │  B  │
 *   │상단↓│프레↓│하단↓│베이직│
 *   ├─────┼─────┼─────┼─────┤
 *   │  7  │  8  │  9  │  S  │
 *   │ P1  │ P2  │ P3  │ 실행 │
 *   ├─────┼─────┼─────┼─────┤
 *   │  *  │  0  │  #  │  M  │
 *   │전체↑│정지 │미사용│모드 │
 *   └─────┴─────┴─────┴─────┘
 *
 * BASIC:
 *   - 짧게: 수동 방향 토글
 *   - 길게: 수동 방향 이동, RELEASE 시 정지
 *   - 7/8/9: 프리셋 선택
 *   - S: 프리셋 실행
 *   - 0: 긴급 정지
 *
 * PRESET:
 *   - 7/8/9: 프리셋 저장
 *   - S: 선택된 프리셋 실행
 *   - 0: 긴급 정지
 */

#include <Keypad.h>
#include <RCSwitch.h>

// ── 핀 및 RF 설정 ──
const int RF_TX_PIN = 10;
RCSwitch mySwitch = RCSwitch();

// ── 4x4 키패드 설정 ──
const byte ROWS = 4;
const byte COLS = 4;

char keys[ROWS][COLS] = {
  {'1', '2', '3', 'P'},
  {'4', '5', '6', 'B'},
  {'7', '8', '9', 'S'},
  {'*', '0', '#', 'M'}
};

byte rowPins[ROWS] = {9, 8, 7, 6};
byte colPins[COLS] = {5, 4, 3, 2};

Keypad keypad = Keypad(
  makeKeymap(keys),
  rowPins,
  colPins,
  ROWS,
  COLS
);

// ── 프로토콜 상수 ──
const byte CMD_STOP        = 0x00;
const byte CMD_UPPER       = 0x01;
const byte CMD_LOWER_F     = 0x02;
const byte CMD_LOWER_B     = 0x03;
const byte CMD_ALL         = 0x04;

const byte CMD_DIR_UPPER   = 0x11;
const byte CMD_DIR_LOWER_F = 0x21;
const byte CMD_DIR_LOWER_B = 0x31;
const byte CMD_DIR_ALL     = 0x41;

const byte DIR_STOP        = 0x00;
const byte DIR_UP          = 0x01;
const byte DIR_DOWN        = 0x02;

// ── 짧게 누름 전용 토글 값 ──
// 0x03: UP 요청 토글
// 0x04: DOWN 요청 토글
//
// RPi는 현재 상태를 확인하여
//   같은 방향 → STOP
//   반대 방향/정지 → 해당 방향
// 으로 해석한다.
const byte DIR_TOGGLE_UP   = 0x03;
const byte DIR_TOGGLE_DOWN = 0x04;

const byte CMD_PRESET_SAVE = 0xA0;
const byte CMD_PRESET_EXEC = 0xA1;

const byte PACKET_HEADER = 0xF0;

const byte POS_TOP    = 0x00;
const byte POS_BOTTOM = 0x64;

// ── 상태 관리 ──
enum RemoteMode {
  MODE_BASIC,
  MODE_PRESET
};

RemoteMode currentMode = MODE_BASIC;

const unsigned int HOLD_TIME_MS = 400;

bool isHolding = false;
char holdingKey = 0;

// 400ms 미만의 방향키 PRESSED 상태 추적
char activeDirKey = 0;

// 모드 변경/긴급정지로 강제 취소된 키
char abortedKey = 0;

byte lastSelectedPreset = 1;

// ── 유틸리티 함수 ──
byte getDirCmdFromKey(char key) {
  // 같은 구동부의 상승·하강 키는 명령 ID를 공유하고, 방향은 명령 값으로 구분한다.
  switch (key) {
    case '1':
    case '4':
      return CMD_DIR_UPPER;

    case '2':
    case '5':
      return CMD_DIR_LOWER_F;

    case '3':
    case '6':
      return CMD_DIR_LOWER_B;

    default:
      return 0;
  }
}

bool isUpKey(char key) {
  return (
    key == '1' ||
    key == '2' ||
    key == '3' ||
    key == '*'
  );
}

bool isDownKey(char key) {
  return (
    key == '4' ||
    key == '5' ||
    key == '6'
  );
}

// ── RF 패킷 전송 ──
void transmitCommand(byte cmdId, byte value) {
  // 상위 바이트부터 [0xF0 헤더][명령 ID][명령 값]으로 배치한다.
  unsigned long packet =
      ((unsigned long)PACKET_HEADER << 16) |
      ((unsigned long)cmdId << 8) |
      value;

  mySwitch.send(packet, 24);

  Serial.print(F("[TX] 0x"));
  Serial.print(packet, HEX);

  Serial.print(F(" -> [CMD=0x"));
  Serial.print(cmdId, HEX);

  Serial.print(F(", VAL=0x"));
  Serial.print(value, HEX);

  Serial.println(F("]"));
}

void transmitAll(byte value, bool isDirection) {
  transmitCommand(
    isDirection ? CMD_DIR_ALL : CMD_ALL,
    value
  );
}

// ── 모드 전환 시 안전 정지 ──
void switchMode(RemoteMode newMode) {
  if (isHolding) {
    if (holdingKey == '*') {
      transmitAll(DIR_STOP, true);
    } else if (
      isUpKey(holdingKey) ||
      isDownKey(holdingKey)
    ) {
      transmitCommand(
        getDirCmdFromKey(holdingKey),
        DIR_STOP
      );
    }

    isHolding = false;
    holdingKey = 0;
  }

  if (activeDirKey != 0) {
    abortedKey = activeDirKey;
    activeDirKey = 0;
  }

  currentMode = newMode;

  Serial.print(F("[MODE] "));
  Serial.println(
    currentMode == MODE_BASIC
      ? F("BASIC")
      : F("PRESET")
  );
}

// ── BASIC PRESSED ──
void handleBasicPressed(char key) {
  if (key >= '7' && key <= '9') {
    lastSelectedPreset = key - '6';

    Serial.print(F("[PRESET] Selected #"));
    Serial.println(lastSelectedPreset);
    return;
  }

  if (key == 'S') {
    Serial.print(F("[PRESET] Execute #"));
    Serial.println(lastSelectedPreset);

    transmitCommand(
      CMD_PRESET_EXEC,
      lastSelectedPreset
    );

    return;
  }
}

// ── PRESET PRESSED ──
void handlePresetPressed(char key) {
  if (key >= '7' && key <= '9') {
    lastSelectedPreset = key - '6';

    Serial.print(F("[PRESET] Save #"));
    Serial.println(lastSelectedPreset);

    transmitCommand(
      CMD_PRESET_SAVE,
      lastSelectedPreset
    );

    return;
  }

  if (key == 'S') {
    Serial.print(F("[PRESET] Execute #"));
    Serial.println(lastSelectedPreset);

    transmitCommand(
      CMD_PRESET_EXEC,
      lastSelectedPreset
    );

    return;
  }
}

// ── PRESSED ──
void handleKeyPressed(char key) {
  // BASIC 모드에서만 방향키의 누름 상태를 추적한다.
  if (
    currentMode == MODE_BASIC &&
    (isUpKey(key) || isDownKey(key))
  ) {
    activeDirKey = key;
  }

  if (key == 'P') {
    switchMode(MODE_PRESET);
    return;
  }

  if (key == 'B') {
    switchMode(MODE_BASIC);
    return;
  }

  if (key == 'M') {
    switchMode(
      currentMode == MODE_BASIC
        ? MODE_PRESET
        : MODE_BASIC
    );
    return;
  }

  if (key == '0') {
    Serial.println(F("[STOP] Emergency Stop"));

    // 전체 긴급정지는 기존대로 CMD_STOP 1회 전송.
    transmitCommand(CMD_STOP, 0x00);

    if (isHolding) {
      isHolding = false;
      holdingKey = 0;
    }

    if (activeDirKey != 0) {
      abortedKey = activeDirKey;
      activeDirKey = 0;
    }

    return;
  }

  if (currentMode == MODE_BASIC) {
    handleBasicPressed(key);
  } else {
    handlePresetPressed(key);
  }
}

// ── HOLD ──
// 중요: 길게 누르기 동작은 기존과 동일.
// HOLD가 발생하면 직접 DIR_UP/DIR_DOWN을 전송한다.
void handleKeyHold(char key) {
  if (currentMode != MODE_BASIC || (!isUpKey(key) && !isDownKey(key))) {
    return;
  }

  isHolding = true;
  holdingKey = key;

  if (isUpKey(key)) {
    if (key == '*') {
      transmitAll(DIR_UP, true);
    } else {
      transmitCommand(
        getDirCmdFromKey(key),
        DIR_UP
      );
    }
  } else if (isDownKey(key)) {
    transmitCommand(
      getDirCmdFromKey(key),
      DIR_DOWN
    );
  }
}

// ── RELEASED ──
void handleKeyReleased(char key) {
  // 강제 취소된 키의 RELEASE는 무시한다.
  if (key == abortedKey) {
    abortedKey = 0;
    activeDirKey = 0;
    return;
  }

  activeDirKey = 0;

  if (currentMode != MODE_BASIC) {
    return;
  }

  if (!isUpKey(key) && !isDownKey(key)) {
    return;
  }

  // ──────────────────────────────────────────
  // 1. 길게 누른 경우
  // ──────────────────────────────────────────
  // 기존 동작 그대로:
  // HOLD에서 방향 시작 → RELEASE에서 STOP
  if (isHolding) {
    if (holdingKey == key) {
      isHolding = false;
      holdingKey = 0;

      if (key == '*') {
        transmitAll(DIR_STOP, true);
      } else {
        transmitCommand(
          getDirCmdFromKey(key),
          DIR_STOP
        );
      }
    }

    return;
  }

  // ──────────────────────────────────────────
  // 2. 짧게 누른 경우
  // ──────────────────────────────────────────
  // 기존 끝점 이동 명령 대신 토글 명령을 보낸다.
  if (key == '*') {
    transmitAll(DIR_TOGGLE_UP, true);
  } else if (isUpKey(key)) {
    transmitCommand(
      getDirCmdFromKey(key),
      DIR_TOGGLE_UP
    );
  } else if (isDownKey(key)) {
    transmitCommand(
      getDirCmdFromKey(key),
      DIR_TOGGLE_DOWN
    );
  }
}

// ── 키패드 이벤트 디스패처 ──
void keypadEvent(char key) {
  // v4에서 # 키는 미사용이다.
  if (key == '#') {
    return;
  }

  switch (keypad.getState()) {
    // 누른 순간에는 모드·프리셋·정지 키를 처리하고 방향키의 누름 상태를 기록한다.
    case PRESSED:
      handleKeyPressed(key);
      break;

    // BASIC 모드에서 방향키를 400ms 동안 누르면 이동을 시작한다.
    case HOLD:
      handleKeyHold(key);
      break;

    // 방향키를 놓으면 짧은 누름은 방향 토글, 긴 누름은 정지 명령을 보낸다.
    case RELEASED:
      handleKeyReleased(key);
      break;

    default:
      break;
  }
}

// ── 초기화 ──
void setup() {
  Serial.begin(9600);

  mySwitch.enableTransmit(RF_TX_PIN);
  mySwitch.setProtocol(1);
  mySwitch.setPulseLength(350);

  // RF 재전송 횟수
  mySwitch.setRepeatTransmit(4);

  keypad.addEventListener(keypadEvent);
  keypad.setHoldTime(HOLD_TIME_MS);
  keypad.setDebounceTime(50);

  Serial.println(F("=================================================="));
  Serial.println(F(" IoTSBC RF Remote v3"));
  Serial.println(F("  - Protocol: [0xF0][CMD_ID][VALUE] (24-bit)"));
  Serial.println(F("  - Short: direction toggle (0x03/0x04)"));
  Serial.println(F("  - Hold: 400ms, existing jog behavior preserved"));
  Serial.println(F("  - BASIC: B / PRESET: P / Toggle: M"));
  Serial.println(F("=================================================="));
  Serial.println(F("[MODE] BASIC (default)"));
}

void loop() {
  keypad.getKey();
}
