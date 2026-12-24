# -*- coding: utf-8 -*-
"""
main_cc1101_v2.py (based on the supplied main (4).py)
RPi5 BLE Peripheral + CC1101 RF433 + XBee + Local Motor Control
CC1101: 3.3V only; GOD0/1 on the PCB mean GDO0/1.
BCM: MOSI=17, MISO/GOD1=18, SCK=22, CSN=4, DATA/GOD0=27.
Install in the existing Pi Python environment: gpiod>=2.2,<3.
Receive-only check (no motor setup): python main_cc1101_v2.py --rf-check
"""
import sys, signal, threading, json, os, time, calendar, builtins, serial, copy, secrets, struct
os.environ.setdefault('GPIOZERO_PIN_FACTORY', 'lgpio')
from gpiozero import PWMOutputDevice, DigitalOutputDevice, Button
from bluezero import peripheral, adapter
import math

# Nano 없이 상단/프레임만 시험한다. 하단 원단 위치는 검사에서 제외한다.
LOCAL_ONLY = '--local-only' in sys.argv

from motion_safety import (AxisGeometry, load_motion_config, crc16, pack_sync,
                           unpack_sync, geom_id, valid_state, newer,
                           SYNC_CMD, SYNC_HEADER, SYNC_VERSION, MAX_SYNC_PAYLOAD)

MOTION_CONFIG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'motion_config.json')
motion_config = load_motion_config(MOTION_CONFIG_PATH)

# ==========================================
# 조정값: 거리 수식 / 엔코더 / 위치 제어
# ==========================================
# 설치값은 motion_config.json의 다섯 항목만 수정한다.
# PPR의 기존 값은 None이다. 아래 10000은 회전당 값이 아닌 전체 스트로크
# 기본값이며, 실측 설정이 완성되기 전의 표시/호환 모델에만 사용한다.
REFERENCE_LENGTH_MM = motion_config.height_mm if motion_config.ready else None
UPPER_DRUM_RADIUS_MM = motion_config.radius_mm if motion_config.ready else None
UPPER_PULSES_PER_REV = motion_config.pulses_per_rev if motion_config.ready else None
UPPER_TOTAL_PULSES = 10000
UPPER_HOME_MM = 0.0
UPPER_MAX_TRAVEL_MM = None
FRAME_DRUM_RADIUS_MM = UPPER_DRUM_RADIUS_MM
FRAME_PULSES_PER_REV = UPPER_PULSES_PER_REV
FRAME_TOTAL_PULSES = 10000
FRAME_HOME_MM = 0.0
FRAME_MAX_TRAVEL_MM = None
MIN_BLIND_GAP_MM = motion_config.safety_gap_mm if motion_config.ready else None

# 기존 제어값 유지: 설치 실측값과 구분하여 Python에서 관리한다.
LOCAL_MOTOR_PWM_HZ = 1000
# 위치 제어는 목표 근처에서도 감속하지 않는다(저속 구간 제거). 아래 두 값은
# calibration.py가 읽고 검증하는 설정이라 이름은 남겨 둔다:
# POSITION_SLOW_ZONE_PERCENT는 더 이상 위치 제어에 쓰이지 않고,
# POSITION_SLOW_SPEED는 위치 오차 보정(보정 모드 수동 이동) 속도로만 쓴다.
POSITION_SLOW_ZONE_PERCENT = 3.0
POSITION_SLOW_SPEED = 0.5
POSITION_FAST_SPEED = 1.0
MANUAL_MOTOR_SPEED = 1.0
MOTOR_LOOP_SECONDS = 0.01
POSITION_REPORT_SECONDS = 1.0
POSITION_SAVE_SECONDS = 5.0

# D는 끝 봉까지 포함하므로 별도 두께/오프셋을 중복 입력하지 않는다.
FRAME_BODY_THICKNESS_MM = motion_config.lower_body_height_mm if motion_config.ready else None
LOWER_END_BAR_THICKNESS_MM = 0.0 if motion_config.ready else None
BOTTOM_CLEARANCE_MM = motion_config.safety_gap_mm if motion_config.ready else None
LOWER_PHYSICAL_HOME_OFFSET_MM = 0.0 if motion_config.ready else None
FRAME_REFERENCE_OFFSET_MM = 0.0

# ==========================================
# 1. RPi5 CLI 상태 표시 및 로거
# ==========================================
_status_lock = threading.RLock()
_status_line = ""
_status_visible = False

def _clear_status_line():
    global _status_visible
    if _status_visible:
        sys.stdout.write("\r\033[2K"); sys.stdout.flush()
        _status_visible = False

def _redraw_status_line():
    global _status_visible
    if _status_line:
        sys.stdout.write("\r\033[2K" + _status_line); sys.stdout.flush()
        _status_visible = True

def console_print(*args, **kwargs):
    with _status_lock:
        _clear_status_line()
        builtins.print(*args, **kwargs)
        _redraw_status_line()

print = console_print
log = console_print

# ==========================================
# 2. 상수 및 설정
# ==========================================
# GATT UUID
SERVICE_UUID       = '0000ffe0-0000-1000-8000-00805f9b34fb'
CMD_CHAR_UUID      = '0000ffe1-0000-1000-8000-00805f9b34fb'
# 프리셋 상태를 앱으로 보내는 채널 (Read + Notify). 기존 CMD_CHAR_UUID는
# write 전용(앱→파이)이라 반대 방향(파이→앱)으로 프리셋 값을 보낼 방법이
# 없었다. 앱은 연결 직후 이 characteristic을 Read해서 현재 프리셋을
# 가져오고, 이후 리모컨/앱이 프리셋을 저장할 때마다 Notify로 갱신된다.
PRESET_CHAR_UUID   = '0000ffe2-0000-1000-8000-00805f9b34fb'
# 실시간 실제 위치를 앱으로 보내는 채널 (Read + Notify). 기존에는 앱이 자기가
# 보낸 명령값을 "이미 도달한 것처럼" 낙관적으로만 표시하고 있어서, 모터가 아직
# 목표까지 이동 중이거나 RF 리모컨으로 조작한 경우 실제 값과 앱 화면 값이
# 서로 달라 보였다. 앱은 연결 직후 Read로 현재값을 가져오고, 이후 current_positions가
# 바뀔 때마다(어떤 경로로 바뀌었든) Notify로 실시간 갱신을 받는다.
POSITION_CHAR_UUID = '0000ffe3-0000-1000-8000-00805f9b34fb'
# 앱 → 파이 시간/스케줄 동기화 채널 (Write). 기존 CMD_CHAR_UUID(2바이트 고정
# 프로토콜)와 별개로 둔 이유는, 스케줄은 이름/요일/커스텀 위치 등 가변 길이
# 데이터라 고정 2바이트로는 표현할 수 없기 때문이다. JSON을 청크로 나눠
# 보내며(6절 "JSON 기반 패킷 구조로 마이그레이션 평가 중"에서 언급된 방향을
# 이 채널에 한해 먼저 적용), 상세 프레이밍은 MSG_* 상수와 on_schedule_write()
# 참고.
SCHEDULE_CHAR_UUID = '0000ffe4-0000-1000-8000-00805f9b34fb'
# 설치값 채널 (Write + Notify). 앱에서 창문 높이(mm)를 조회/변경한다.
# 프레이밍은 MSG_CONFIG_* 상수와 on_install_config_write() 참고 (규격서 3.6절).
INSTALL_CONFIG_CHAR_UUID = '0000ffe5-0000-1000-8000-00805f9b34fb'

# 설치값 채널 메시지 타입. Write/Notify 타입 값을 다르게 쓰는 이유는 아래
# MSG_SCHED_NOTIFY_* 주석과 같다(echo 문제).
MSG_CONFIG_SET_HEIGHT    = 0x70  # 앱 → 파이: [0x70][높이 mm uint16 LE]
MSG_CONFIG_NOTIFY_STATUS = 0x71  # 파이 → 앱: [0x71][높이 u16][최소 높이 u16][상태]
MSG_CONFIG_REQUEST       = 0x73  # 앱 → 파이: 현재 설치값을 Notify로 요청
CONFIG_STATUS_OK, CONFIG_STATUS_UNSET, CONFIG_STATUS_REJECTED, CONFIG_STATUS_ERROR = 0, 1, 2, 3

# 위치 오차 보정(원점 재설정) 메시지 타입 -- 같은 설치값 채널을 쓴다(규격서 3.7절).
MSG_CALIB_ENTER  = 0x74  # 앱 → 파이: 보정 모드 진입
MSG_CALIB_CANCEL = 0x75  # 앱 → 파이: 보정 모드 취소(원점 변경 없음)
MSG_CALIB_JOG    = 0x76  # 앱 → 파이: [0x76][축 0x01/0x02/0x03][방향 0=정지 1=UP 2=DOWN], 누르는 동안 반복
MSG_CALIB_SET_ORIGIN = 0x77  # 앱 → 파이: 현재 위치를 세 축 0으로 등록
MSG_CALIB_NOTIFY = 0x72  # 파이 → 앱: [0x72][요청 타입(자발적이면 0)][보정 모드 0/1][결과]
CALIB_RESULT_OK, CALIB_RESULT_NOT_READY, CALIB_RESULT_ORIGIN_FAILED, CALIB_RESULT_NOT_ACTIVE = 0, 1, 2, 3
# 보정 이동은 저속으로만 한다(기존 위치 제어의 감속 구간 속도 재사용).
CALIBRATION_MOTOR_SPEED = POSITION_SLOW_SPEED
# 데드맨: 앱은 누르는 동안 약 0.2초마다 이동 명령을 다시 보낸다. 이 시간 안에
# 다음 명령이 안 오면(손 뗌 패킷 유실, 앱 종료, 연결 끊김) 스스로 멈춘다.
CALIBRATION_HOLD_TIMEOUT_SECONDS = 0.6
# 스톨 정지: 보정 이동 중 이 시간 동안 엔코더 펄스가 안 늘면 끝에 닿은 것으로 보고
# 출력을 끊는다(모터가 막힌 채 버티는 시간 제한). 실기에서 조정 필요.
CALIBRATION_STALL_SECONDS = 0.3
# 원점 등록 전 모터 관성 펄스가 가라앉기를 기다리는 시간.
CALIBRATION_SETTLE_SECONDS = 0.2
# 원점 등록 후 Nano 재동기화(카운트 0 적용)를 기다리는 최대 시간.
CALIBRATION_LOWER_SYNC_SECONDS = 4.0

# Command ID
CMD_STOP    = 0x00
CMD_UPPER   = 0x01
CMD_LOWER_F = 0x02
CMD_LOWER_B = 0x03
CMD_ALL     = 0x04

CMD_DIR_UPPER   = 0x11
CMD_DIR_LOWER_F = 0x21
CMD_DIR_LOWER_B = 0x31
CMD_DIR_ALL     = 0x41

DIR_STOP = 0x00
DIR_UP   = 0x01
DIR_DOWN = 0x02
DIR_TOGGLE_UP   = 0x03
DIR_TOGGLE_DOWN = 0x04

CMD_PRESET_SAVE = 0xA0
CMD_PRESET_EXEC = 0xA1

# 스케줄 동기화 메시지 타입 (앱 → 파이, Write)
MSG_TIME_SYNC   = 0x20 # payload: 4바이트 little-endian epoch(초, UTC)
MSG_SCHED_START = 0x10 # payload 없음 -- 새 스케줄 목록 수신 시작(버퍼 초기화)
MSG_SCHED_CHUNK = 0x11 # payload: JSON 조각(UTF-8 바이트)
MSG_SCHED_END   = 0x12 # payload 없음 -- 버퍼 조립 완료, 파싱 후 전체 교체
MSG_SCHED_REQUEST = 0x13 # payload 없음 -- 앱이 연결 직후 보냄. 받으면 현재 스케줄
                          # 전체 목록을 아래 NOTIFY 프레이밍으로 응답한다.

# 파이 → 앱 스케줄 Notify 메시지 타입. Write 방향(위 MSG_SCHED_START 등)과
# 반드시 다른 값을 써야 한다 -- bluezero의 WriteValue()는 write_callback
# 호출 후 자기 Value를 그 값으로 Set()하는데, 이게 PropertiesChanged를
# 발생시켜서 BlueZ가 "구독 중인 클라이언트"(=방금 그걸 쓴 앱 자신)에게도
# 그대로 Notify로 echo해버린다. Write/Notify가 같은 타입 바이트를 쓰면 앱이
# "자기가 방금 쓴 편집 내용"을 "파이가 보낸 진짜 최신 목록"으로 착각해서
# 처리해버리고, 그게 실제 notify_schedules_updated() 전송과 뒤섞여 스케줄이
# 사라지는 것처럼 보이는 버그의 원인이었다.
MSG_SCHED_NOTIFY_START = 0x30
MSG_SCHED_NOTIFY_CHUNK = 0x31
MSG_SCHED_NOTIFY_END   = 0x32

# 파이 → 앱 스케줄 Notify 프레이밍의 청크 크기. 앱 → 파이 쓰기 방향과 동일하게
# 기본 BLE ATT MTU(23바이트)에서 여유를 둔다 -- MTU 협상 결과를 신뢰하지 않는다.
SCHEDULE_NOTIFY_CHUNK_SIZE = 18

# 프리셋 이름/아이콘 동기화 메시지 타입 (앱 → 파이, Write). 위치값은 여전히
# CMD_PRESET_SAVE(현재 모터 위치를 그대로 스냅샷)로 저장하지만, 이름/아이콘은
# 파이가 알 수 없는 앱 전용 문자열이라 앱이 명시적으로 써줘야 한다. 스케줄과
# 똑같은 이유(문자열이라 2바이트 고정 명령에 못 담음)로 같은 START/CHUNK/END
# 프레이밍을 그대로 재사용한다. 스케줄과 겹치지 않는 값을 쓴다.
MSG_PRESET_START = 0x50
MSG_PRESET_CHUNK = 0x51
MSG_PRESET_END   = 0x52
MSG_PRESET_REQUEST = 0x53  # payload 없음 -- 앱이 연결 직후 보냄. 받으면 현재
                            # 프리셋 전체 목록을 아래 NOTIFY 프레이밍으로 응답한다.
MSG_PRESET_SAVE_CHECKED = 0x54
# 같은 START/CHUNK/END 프레이밍에 배열이 아니라 {"op": "save", ...} 객체가 오면
# "목표 위치로 이동 → 전부 멈출 때까지 대기 → 확인 → 위치+이름+아이콘 저장"을
# 파이가 끝까지 혼자 처리한다(앱 연결이 중간에 끊겨도 계속). 결과는 슬롯의
# save_result에 남겨 프리셋 목록 Notify(saveResult)로 알려준다.
# 이동 시작부터 저장까지 기다리는 최대 시간(초). 세 축이 차례로 움직여도 충분하게 잡는다.
PRESET_SAVE_TIMEOUT_SEC = 120.0
PRESET_SAVE_POLL_SEC = 0.25
# 전부 멈췄는데 위치가 목표와 다를 때 바로 실패하지 않고 이만큼 더 지켜본다
# (충돌 회피로 한 축이 다른 축을 기다리는 사이 잠깐 멈춰 보이는 경우).
PRESET_SAVE_SETTLE_SEC = 2.0
# 아직 움직이는 중이거나 잠깐 확인할 수 없는 상태 -- 시간 안에서는 계속 기다린다.
PRESET_SAVE_WAIT_REASONS = ('moving', 'stop_pending', 'link_unavailable', 'lower_state_unavailable')

# 파이 → 앱 프리셋 Notify 메시지 타입. Write 방향과 겹치면 안 되는 이유는
# 위 MSG_SCHED_NOTIFY_* 주석과 동일(echo 문제).
MSG_PRESET_NOTIFY_START = 0x60
MSG_PRESET_NOTIFY_CHUNK = 0x61
MSG_PRESET_NOTIFY_END   = 0x62

PRESET_NOTIFY_CHUNK_SIZE = 18

# 앱 scheduleEngine.ts와 동일한 값 (일치시켜야 앱/파이가 "지금 실행해야 하는
# 스케줄인지"를 같은 기준으로 판단한다)
SCHEDULE_CATCHUP_WINDOW_SEC = 120   # CATCH_UP_WINDOW_MS
SCHEDULE_CHECK_INTERVAL_SEC = 1 #원래 앱의 TICK_INTERVAL_MS(15000ms)보다 촘촘하게 검사

# RF & XBee
RF_HEADER = 0xF0
DIR_STATUS_HEADER = 0xE1 # 하단 MCU 현재 명령 방향 보고
MOTION_STATUS_HEADER = 0xE2  # 하단 token/state/position/target 상태 프레임 (8바이트)
COLLISION_ACK_HEADER = 0xE4
CMD_COLLISION_LIMIT = 0xD1
# 보정 모드 하단 원단 수동 이동 (Pi → Nano). VALUE: 0=정지 1=UP 2=DOWN.
# Nano는 짧은 데드맨으로 스스로 멈추므로 Pi가 누르는 동안 반복 전송한다.
CMD_CALIB_JOG = 0xD2
# BCM numbering, software SPI (not the occupied hardware SPI0 pins).
RF_RECEIVE_PIN = 27       # GOD0/GDO0 -> physical pin 13
RF_SPI_MOSI_PIN = 17      # SI/MOSI   -> physical pin 11
RF_SPI_MISO_PIN = 18      # GOD1/MISO -> physical pin 12
RF_SPI_SCK_PIN = 22       # SCK       -> physical pin 15
RF_SPI_CSN_PIN = 4        # CSN       -> physical pin 7
RF_GPIO_CHIP = None       # Pi 5 RP1 auto-detection; optional /dev/gpiochipN
RF_FREQUENCY_HZ = 433_920_000
RF_CRYSTAL_HZ = 26_000_000
RF_PULSE_US = 350.0       # Existing remote: protocol 1, 24 bits, repeat 4
RF_SPI_HALF_PERIOD_SECONDS = 0.000005
RF_MAX_FRAME_AGE_SECONDS = 0.5
XBEE_PORT = os.environ.get('IOTSBC_XBEE_PORT', '/dev/ttyAMA0')
XBEE_BAUD = 9600
XBEE_WRITE_TIMEOUT = 1.0
XBEE_AT_GUARD_SECONDS = 4.0
XBEE_AT_RESPONSE_SECONDS = 5.0
XBEE_BREAK_SECONDS = 6.5
XBEE_BREAK_RESPONSE_SECONDS = 2.0
XBEE_RESET_WAIT_SECONDS = 4.0
CMD_HEARTBEAT = 0xC0
HEARTBEAT_SECONDS = 0.5

# RPi5 GPIO Pin
MOTOR_A_PWMA = 12; MOTOR_A_AIN1 = 23; MOTOR_A_AIN2 = 24
HALL_A1 = 16; HALL_B1 = 20

MOTOR_B_PWMB = 13; MOTOR_B_BIN1 = 5; MOTOR_B_BIN2 = 6
HALL_A2 = 21; HALL_B2 = 26

MOTOR_STBY = 25

CMD_NAMES = {
    CMD_STOP: "긴급 정지", CMD_UPPER: "상단 블라인드", CMD_LOWER_F: "하단 프레임",
    CMD_LOWER_B: "하단 블라인드", CMD_ALL: "전체 동시(위치)",
    CMD_DIR_UPPER: "상단 방향제어", CMD_DIR_LOWER_F: "하단프레임 방향제어",
    CMD_DIR_LOWER_B: "하단블라인드 방향제어", CMD_DIR_ALL: "전체 동시(방향)",
    CMD_PRESET_SAVE: "프리셋 저장", CMD_PRESET_EXEC: "프리셋 실행",
}

DIR_TO_POS_CMD = {
    CMD_DIR_UPPER: CMD_UPPER,
    CMD_DIR_LOWER_F: CMD_LOWER_F,
    CMD_DIR_LOWER_B: CMD_LOWER_B,
    CMD_DIR_ALL: CMD_ALL,
}

# ==========================================
# 3. 전역 상태 및 동기화 Lock
# ==========================================
current_positions = {CMD_UPPER: 0, CMD_LOWER_F: 0, CMD_LOWER_B: 0}
# 실제 파일에서 읽은 축만 복원한다. 저장 이력이 없으면 새 모델의 P=0, x=x0를
# 유지해야 하단 홈(x_b0=L)을 0%로 잘못 덮어쓰지 않는다.
restored_position_ids = set()
# 표시용 %와 별도로 보관하는 선택적 원본 카운트. 기존 기준 위치 판정은 유지한다.
local_counts = {}
target_positions  = {CMD_UPPER: 0, CMD_LOWER_F: 0, CMD_LOWER_B: 0}
manual_directions = {CMD_UPPER: DIR_STOP, CMD_LOWER_F: DIR_STOP, CMD_LOWER_B: DIR_STOP}

STATE_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'state.json')
_config_updating = False
_state_config_unresolved = False
_motion_config_signature = None
config_lock = threading.Lock()
MAX_PRESETS = 3
presets = {}
schedules = {}

# PRESET_CHAR_UUID characteristic 객체 참조. main()에서 BLE peripheral을
# 구성할 때 채워지고, 프리셋이 저장될 때마다 이 객체의 set_value()를 호출해
# 연결된 앱에 Notify를 보낸다 (main() 실행 전에는 None이라 그 전에는
# 프리셋이 저장돼도 Notify를 보내지 않는다 — 앱은 연결 시점에 Read로
# 최신값을 가져오므로 문제 없음).
preset_char = None

# POSITION_CHAR_UUID characteristic 객체 참조. main()에서 채워지고, motor_loop가
# 1초마다 current_positions가 바뀌었는지 확인해 바뀐 경우에만 이 객체의
# set_value()를 호출해 Notify를 보낸다.
position_char = None

# SCHEDULE_CHAR_UUID characteristic 객체 참조. main()에서 채워지고, on_schedule_write가
# 스케줄을 저장한 직후 이 객체의 set_value()를 호출해 Notify를 보낸다.
# (스케줄의 진짜 주체는 파이다 -- 앱은 연결 시점에 Read로 파이에 저장된
# 최신 스케줄 목록을 가져오고, 편집한 내용만 Write로 반영한다.)
schedule_char = None
# INSTALL_CONFIG_CHAR_UUID characteristic 객체 참조. main()에서 채워진다.
install_config_char = None
# 앱에서 온 창문 높이 변경을 한 번에 하나씩 처리한다.
install_config_job_lock = threading.Lock()
# 위치 오차 보정 모드 상태
calibration_active = False
calibration_lock = threading.RLock()
calibration_lower_deadline = None  # 하단 원단 보정 이동 데드맨(Pi 쪽)
calibration_origin_busy = False    # 원점 등록 처리 중(이동 명령 거부)
# 원점 등록 후 Nano에 "기준이 있어도 카운트를 덮어쓰라"는 apply를 보내야 하는지
lower_rehome_pending = False
# 마지막으로 Notify를 보낸 위치 스냅샷 — 변화가 없으면 다시 보내지 않는다.
_last_notified_positions = None

stop_epoch = 0
_cmd_ctx = threading.local()


class _Superseded(RuntimeError): pass


def _cmd_current():
    epoch = getattr(_cmd_ctx, 'epoch', None)
    return epoch is None or epoch == stop_epoch


class _EpochLock:
    def __init__(self): self.lock = threading.RLock()
    def __enter__(self):
        self.lock.acquire()
        if not _cmd_current():
            self.lock.release(); raise _Superseded('command cancelled by STOP')
        return self
    def __exit__(self, *args): self.lock.release()


def mark_motion_command():
    """handle_command를 거치지 않고 시작하는 이동(스케줄, 프리셋 저장)도 새 이동
    명령으로 기록한다. 진행 중인 프리셋 저장 대기는 command_epoch가 바뀐 것을 보고
    "다른 명령이 끼어들었다"고 판단해 저장을 취소한다.
    반환: (지금의 stop_epoch, 이 이동의 command_epoch)"""
    global command_epoch
    with motor_lock:
        command_epoch += 1
        return stop_epoch, command_epoch


def _dispatch(fn, *args, accepted_epoch=None):
    prev = getattr(_cmd_ctx, 'epoch', None)
    try:
        with motor_lock:
            _cmd_ctx.epoch = (stop_epoch if accepted_epoch is None else accepted_epoch) if prev is None else prev
        if not _cmd_current(): return False
        return fn(*args)
    except _Superseded:
        return False
    finally:
        _cmd_ctx.epoch = prev


state_lock = _EpochLock()
motor_lock = _EpochLock()
xbee_lock  = threading.Lock()
save_lock = threading.Lock()
preset_notify_lock = threading.Lock()
schedule_notify_lock = threading.Lock()
preset_save_lock = threading.Lock()
_preset_save_cache = {}
command_epoch = 0
local_fault = False
stop_dirty = threading.Event()
link_lock = threading.RLock()
link_session = secrets.randbits(32)
link_generation = 0
link_boot = None
link_ready = False
link_last_report = None
link_last_rx = 0.0
link_last_query = 0.0
lower_state = None
lower_legacy = False
lower_stop_checkpoint = False
lower_save_t = 0.0
link_geom = None
link_apply = None
lower_moving = False
lower_axis_meta = None
_xb_diag_lock = threading.Lock()
_xb_rx_bytes = 0
_xb_sync_rx = 0
_xb_sync_bad = 0
_xb_legacy_rx = 0
_xb_init_t = 0.0
_link_diag_times = {}
collision_sent = None
collision_ack = None
collision_sent_at = 0.0
collision_lock = threading.RLock()
collision_wake = threading.Event()
collision_applied = None
collision_granted = None
collision_pending = None
collision_jobs = []
collision_job_generation = 0
collision_lower_goal = None
collision_lower_down_report = None
collision_descent_cap = None
collision_context = None
collision_toggle = None
collision_toggle_seq = secrets.randbits(32)
# 두 축 동시 하강은 기존 바닥 안전거리 외에 D1 한 단계만큼 여유를 둔다.
JOINT_DESCENT_CLEARANCE_PERCENT = 1.0

# 하단 Nano 정지 동기화 단계.
# STOP 명령 전에 전송된 E0가 늦게 도착해도 정지 위치로 확정하지 않도록
# E1 STOP 확인 후에 도착한 첫 E0만 정지 위치로 사용한다.
LOWER_STOP_SYNC_IDLE = 0
LOWER_STOP_SYNC_WAIT_ACK = 1
LOWER_STOP_SYNC_WAIT_POSITION = 2
lower_stop_sync_state = LOWER_STOP_SYNC_IDLE

# STOP을 Nano로 보낸 뒤 정지 보고(state: 정지)가 올 때까지 STOP을 다시 보낸다.
# XBee로 한 번 보낸 STOP이 유실되면 하단이 목표/한계까지 계속 움직이기 때문이다.
# 그 사이 하단으로 새 이동 명령이 나가면(lower_motion_seq 증가) 곧바로 그만둔다 --
# 그 뒤에 STOP이 따라가면 방금 보낸 이동을 멈춰버린다.
LOWER_STOP_RESEND_SECONDS = 0.3
LOWER_STOP_RESEND_LIMIT_SECONDS = 30.0   # 하단 전 구간 이동 시간보다 길게
lower_motion_seq = 0         # xbee_fwd가 하단으로 이동 명령을 보낼 때마다 증가
_lower_stop_resend_job = 0   # 가장 최근 STOP의 재전송 작업 번호

# 이동 중 반대 방향 명령을 보낸 뒤 Nano의 E1 방향 확인이 올 때까지는
# 이전 방향에서 큐에 남아 있던 E0 위치를 반영하지 않는다.
lower_direction_change_pending = None

# Nano 위치 프레임 [E0, SEQUENCE, POSITION]의 마지막 순번.
# 0~255 순환을 고려해 오래된/중복 위치 프레임을 거른다.
last_xbee_position_sequence = None

# 스케줄 목록을 BLE로 청크 전송받는 동안 조립 중인 버퍼
# (MSG_SCHED_START ~ MSG_SCHED_END).
_schedule_sync_buffer = bytearray()

# MSG_SCHED_START가 알려준 "전체 JSON 바이트 길이"(uint16). MSG_SCHED_END에서
# 실제로 조립된 바이트 수와 이 값을 비교해, 두 동기화 전송이 겹쳐(interleave)
# 버퍼가 섞이는 등의 손상을 우연한 json.loads 성공/실패에만 맡기지 않고
# 명시적으로 감지해 버릴 수 있다.
_schedule_sync_expected_len = None

# 프리셋 이름/아이콘을 BLE로 청크 전송받는 동안 조립 중인 버퍼 (스케줄과 동일한
# START~END 프레이밍 패턴, MSG_PRESET_* 참고).
_preset_sync_buffer = bytearray()
_preset_sync_expected_len = None

# --- BLE 시간 동기화 상태 ---
# 절대로 state.json에 저장하지 않는다: RTC 모듈이 없어 부팅 직후 시스템 시각을
# 신뢰할 수 없으므로, 앱이 BLE로 최초 한 번이라도 연결되어 시간을 보내주기
# 전까지는 time_synced=False이고 스케줄은 절대 실행되지 않는다. 전원이 꺼졌다
# 켜지면(=프로세스 재시작) 이 값들은 무조건 초기값으로 돌아가 다시 최소 한 번의
# BLE 시간 동기화를 요구한다.
time_synced = False
synced_epoch = None # 마지막으로 앱이 보내준 epoch(초, UTC)
synced_monotonic = None  # 그 값을 받은 시점의 time.monotonic() -- 이후 흐른 시간만큼 더해 현재 시각을 추정

# 앱(스마트폰)의 UTC 오프셋(초). 예: 한국(KST, UTC+9) = 32400.
# 스케줄의 "HH:MM"은 라즈베리파이 OS의 시스템 타임존이 아니라 이 값을 기준으로
# 해석한다 -- 그래야 파이 OS의 타임존 설정이 틀려도(흔히 초기 설정 시 UTC로
# 남아있는 경우가 많다) 스케줄이 앱을 쓰는 사람이 보는 실제 벽시계 기준으로
# 정확히 맞는다. None이면(구버전 앱 등) 부득이하게 파이 OS의 시스템 타임존으로
# 대체한다.
synced_utc_offset_sec = None

rf_running = True
rf_thread = None
xb_ser = None
motor_nodes = {}
stby_pin = None

# RF 디바운싱
RF_ONE_SHOT_CMDS = {
    CMD_STOP, CMD_UPPER, CMD_LOWER_F, CMD_LOWER_B, CMD_ALL,
    CMD_PRESET_SAVE, CMD_PRESET_EXEC,
}

# 방향 명령:
# 반복 수신을 허용하지만 너무 빠른 동일 패킷 반복은 무시.
RF_ONE_SHOT_DEBOUNCE = 0.60
RF_DIRECTION_DEBOUNCE = 0.08

# RF 로그 표시용
RF_DUP_LOG = False

last_rf_code = None
last_rf_time = 0.0
last_rf_direction_code = None
last_rf_direction_time = 0.0

# ==========================================
# 4. 상태 영속성 (Load / Save / Encode)
# ==========================================
def get_raw_position(motor_id):
    """저장/변환에는 정수 표시값 대신 엔코더의 정밀 창 기준 %를 쓴다."""
    node = motor_nodes.get(motor_id)
    if node is not None: return node.hal.precise_pos
    if motor_id == CMD_LOWER_B and valid_state(lower_state): return float(lower_state['pos'])
    return float(current_positions.get(motor_id, 0))


def _position_save_snapshot():
    # %가 0/100으로 표시되어도 범위 밖 추가 펄스가 바뀌면 저장한다.
    return (tuple(get_raw_position(mid) for mid in (CMD_UPPER, CMD_LOWER_F, CMD_LOWER_B)),
            tuple((mid, node.hal.count) for mid, node in sorted(motor_nodes.items())))


def app_position_bounds():
    """앱의 가상 높이 K와 프레임 원점. 안전 조건을 u<=f, f+l<=100으로 만든다."""
    if not motion_config.ready: return None
    origin = MIN_BLIND_GAP_MM
    span = (REFERENCE_LENGTH_MM - FRAME_REFERENCE_OFFSET_MM - FRAME_BODY_THICKNESS_MM
            - LOWER_END_BAR_THICKNESS_MM - BOTTOM_CLEARANCE_MM - origin)
    if not LOCAL_ONLY: span -= LOWER_PHYSICAL_HOME_OFFSET_MM
    if span <= 0: raise ValueError('no usable app position span')
    return span, origin


def app_to_raw_position(motor_id, percent):
    """BLE 위치 명령만 역변환한다. RF/저장 상태/Nano는 기존 창 기준 %를 유지한다."""
    percent = max(0.0, min(100.0, float(percent)))
    bounds = app_position_bounds()
    if bounds is None: return percent
    span, origin = bounds
    position = span * percent / 100.0 + (origin if motor_id == CMD_LOWER_F else 0.0)
    return position / REFERENCE_LENGTH_MM * 100.0


def raw_to_app_position(motor_id, percent):
    bounds = app_position_bounds()
    if bounds is None: return max(0.0, min(100.0, float(percent)))
    span, origin = bounds
    position = float(percent) / 100.0 * REFERENCE_LENGTH_MM
    if motor_id == CMD_LOWER_F: position -= origin
    return max(0.0, min(100.0, position / span * 100.0))


def app_position_byte(motor_id, percent):
    # 변환 후 한 번만 반올림해 최대 위치의 펄스 오차가 99% 표시로 남지 않게 한다.
    return max(0, min(100, int(math.floor(raw_to_app_position(motor_id, percent) + 0.5))))


def _motion_config_values(config):
    return {key: getattr(config, key) for key in config.KEYS}


def _previous_state_geometry(data, config):
    """설정 스냅샷을 우선 사용하고, 구형 파일은 카운트/보정 ID로 검증한다."""
    geometry = config.axis()
    if data.get('motion_config_id') == config.config_id:
        return geometry
    previous = data.get('motion_config')
    if isinstance(previous, dict):
        previous = type(config)(previous)
        if previous.ready and previous.config_id == data.get('motion_config_id'):
            return previous.axis()
        raise ValueError('저장된 이전 config와 ID가 일치하지 않습니다')
    records = []
    for mid, record in data.get('local_counts', {}).items():
        if isinstance(record, dict):
            records.append((record.get('count'), data.get('positions', {}).get(str(mid)), record.get('geom')))
    lower = data.get('lower_state')
    if valid_state(lower):
        records.append((lower.get('count'), lower.get('pos'), lower.get('geom')))
    records = [(count, pos, geo) for count, pos, geo in records
               if type(count) is int and -(1 << 31) <= count < (1 << 31)
               and type(pos) in (int, float) and math.isfinite(pos) and isinstance(geo, str)]
    if records and all(geo == geom_id(geometry) for _, _, geo in records):
        return geometry  # 높이는 같고 안전거리/본체 치수만 달라진 구형 상태.
    for count, pos, geo in records:
        if count <= 0 or not 0 < pos < 100: continue
        height = count * geometry.units_per_pulse * 100.0 / pos
        for candidate in (height, round(height, 9), round(height, 6)):
            try:
                previous = AxisGeometry(10000, candidate, config.radius_mm, config.pulses_per_rev)
            except ValueError:
                continue
            if all(saved_geo == geom_id(previous) for _, _, saved_geo in records):
                log('[CONFIG] 구형 상태의 카운트/위치/보정 ID로 이전 좌표계 확인')
                return previous
    raise ValueError('이전 config 기록이 없어 변환 불가: 원래 config로 한 번 실행해 기록을 보존하세요')


def _rebase_saved_state(data, config):
    if not config.ready: raise ValueError('새 설치값이 미완성입니다')
    previous = _previous_state_geometry(data, config)
    geometry = config.axis()
    result = copy.deepcopy(data)
    positions = result.setdefault('positions', {})
    counts = result.setdefault('local_counts', {})
    def convert(percent):
        value = float(percent)
        if not math.isfinite(value) or not 0 <= value <= 100: raise ValueError('잘못된 저장 위치')
        return geometry.count_to_percent(previous.percent_to_count(value))
    for key, position in list(positions.items()):
        record = counts.get(str(key))
        count = record.get('count') if isinstance(record, dict) else None
        if (type(count) is int and -(1 << 31) <= count < (1 << 31)
                and record.get('geom') == geom_id(previous)):
            positions[key] = geometry.count_to_percent(count)
            counts[str(key)] = dict(count=count, geom=geom_id(geometry))
        else:
            positions[key] = convert(position)
            if int(key) in (CMD_UPPER, CMD_LOWER_F):
                count = previous.percent_to_count(position)
                counts[str(key)] = dict(count=count, geom=geom_id(geometry))
    for key, value in list(result.get('targets', {}).items()):
        result['targets'][key] = convert(value)
    for preset in result.get('presets', {}).values():
        if isinstance(preset, dict):
            for key in ('upper', 'frame', 'blind'):
                if key in preset: preset[key] = convert(preset[key])
    lower = result.get('lower_state')
    if valid_state(lower):
        if lower['geom'] != geom_id(previous): raise ValueError('하단 저장 좌표계 불일치')
        lower['pos'] = geometry.count_to_percent(lower['count'])
        lower['geom'] = geom_id(geometry)
        lower.pop('collision_limit', None)
        lower.update(moving=False, direction=DIR_STOP, fault='')
        positions[str(CMD_LOWER_B)] = lower['pos']
    result['motion_config_id'] = config.config_id
    result['motion_config'] = _motion_config_values(config)
    return result


def _set_motion_config(config):
    global motion_config, REFERENCE_LENGTH_MM, UPPER_DRUM_RADIUS_MM, UPPER_PULSES_PER_REV
    global FRAME_DRUM_RADIUS_MM, FRAME_PULSES_PER_REV, MIN_BLIND_GAP_MM
    global FRAME_BODY_THICKNESS_MM, LOWER_END_BAR_THICKNESS_MM, BOTTOM_CLEARANCE_MM
    global LOWER_PHYSICAL_HOME_OFFSET_MM
    motion_config = config
    REFERENCE_LENGTH_MM = config.height_mm
    UPPER_DRUM_RADIUS_MM = FRAME_DRUM_RADIUS_MM = config.radius_mm
    UPPER_PULSES_PER_REV = FRAME_PULSES_PER_REV = config.pulses_per_rev
    MIN_BLIND_GAP_MM = BOTTOM_CLEARANCE_MM = config.safety_gap_mm
    FRAME_BODY_THICKNESS_MM = config.lower_body_height_mm
    LOWER_END_BAR_THICKNESS_MM = LOWER_PHYSICAL_HOME_OFFSET_MM = 0.0


def apply_motion_config(values, persist=True):
    """앱/파일 변경의 공통 진입점. 0점과 카운트는 유지하고 이동은 재개하지 않는다."""
    global _config_updating, stop_epoch, command_epoch, current_positions, target_positions
    global presets, schedules, lower_state, lower_legacy, local_fault
    global _last_notified_positions
    config = type(motion_config)(values)
    if not config.ready: raise ValueError('미입력 설치값: ' + config.reason)
    with config_lock:
        if _motion_config_values(config) == _motion_config_values(motion_config): return True
        previous_epoch = getattr(_cmd_ctx, 'epoch', None)
        _cmd_ctx.epoch = None
        try:
            with motor_lock:
                _config_updating = True
                stop_epoch += 1; command_epoch += 1
                stop_local()
            xbee_fwd(CMD_STOP, 0)
            was_ready = motion_config.ready
            data = _state_snapshot()
            if motion_config.ready:
                data = _rebase_saved_state(data, config)
            else:
                data['motion_config'] = _motion_config_values(config)
                data['motion_config_id'] = config.config_id
            invalidate_link()
            if persist:
                temporary = MOTION_CONFIG_PATH + '.tmp'
                with open(temporary, 'w', encoding='utf-8') as stream:
                    json.dump(values, stream, ensure_ascii=False, indent=2)
                    stream.flush(); os.fsync(stream.fileno())
                os.replace(temporary, MOTION_CONFIG_PATH)
            with motor_lock:
                _set_motion_config(config)
                with state_lock:
                    current_positions.update({int(k): float(v) for k, v in data.get('positions', {}).items()})
                    presets = data.get('presets', {})
                    schedules = data.get('schedules', {})
                    lower_state = data.get('lower_state')
                    lower_legacy = False
                    local_counts.clear(); local_counts.update(data.get('local_counts', {}))
                    for mid, node in motor_nodes.items():
                        node.hal.geometry = build_local_geometry(mid)
                        node.hal.total_pulses = node.hal.geometry.total_pulses
                        current_positions[mid] = node.hal.pos
                        node.tgt = node.hal.precise_pos
                    target_positions.update(current_positions)
                    _last_notified_positions = None
            if not was_ready or _state_config_unresolved:
                # 미완성 설정(예: height_mm=null)으로 부팅했거나 저장 위치가 변환 보류
                # (_state_config_unresolved)인 경우, 메모리에는 복원된 위치가 없다. 부팅 때와
                # 같은 순서로 파일에서 다시 읽어 새 설정 기준으로 위치/기준을 복원한다.
                load_state()
                with motor_lock:
                    restore_local_positions()
                    if stby_pin is not None and motor_nodes and all(n.reference_valid for n in motor_nodes.values()):
                        stby_pin.on()
                    _last_notified_positions = None
            if _state_config_unresolved:
                # 저장 위치를 새 설정으로 변환할 수 없으면 덮어쓰지 않고 보존만 한다(부팅 때와 같음).
                log('[CONFIG] 설정 적용 완료. 저장 위치는 변환 불가로 보존만 함: 기준 위치 재등록 필요')
            elif not save_state():
                local_fault = True; stop_local(disable=True)
                raise OSError('설정 적용 후 상태 저장 실패')
            log('[CONFIG] 메인 설정 적용: 기존 카운트/기준 위치 유지, 위치 % 재계산 완료')
        finally:
            _config_updating = False
            _cmd_ctx.epoch = previous_epoch
    previous_epoch = getattr(_cmd_ctx, 'epoch', None)
    _cmd_ctx.epoch = None
    try:
        if not LOCAL_ONLY: request_lower_sync()
        notify_position_updated()
        notify_presets_updated()
    finally:
        _cmd_ctx.epoch = previous_epoch
    return True


def reload_motion_config():
    """메모장 편집도 1초 주기로 감지한다. 잘못된 파일은 마지막 정상 설정을 유지한다."""
    global _motion_config_signature
    try:
        stat = os.stat(MOTION_CONFIG_PATH)
        signature = (stat.st_mtime_ns, stat.st_size)
        if signature == _motion_config_signature: return False
        config = load_motion_config(MOTION_CONFIG_PATH)
        result = apply_motion_config(_motion_config_values(config), persist=False)
        _motion_config_signature = signature
        # 메모장 편집 등으로 바뀐 값도 연결 중인 앱 화면에 바로 반영한다.
        if result: notify_install_config()
        return result
    except (OSError, ValueError, TypeError, KeyError) as error:
        signature = ('invalid', str(error))
        if signature != _motion_config_signature:
            log('[CONFIG] 새 설정 적용 거부 (마지막 정상 설정 유지): ' + str(error))
            _motion_config_signature = signature
        return False


def load_state():
    global current_positions, target_positions, presets, schedules
    global lower_state, lower_legacy, _state_config_unresolved
    _state_config_unresolved = False
    lower_state = None; lower_legacy = False
    try:
        restored_position_ids.clear()
        local_counts.clear()
        if not os.path.exists(STATE_FILE):
            presets = {}; schedules = {}
            log("저장된 상태 없음 (로컬 축은 설정한 홈 좌표로 시작)")
            return

        with open(STATE_FILE, 'r', encoding='utf-8') as f:
            data = json.load(f)
        reference_matches = data.get('motion_config_id') == motion_config.config_id
        if not reference_matches:
            try:
                data = _rebase_saved_state(data, motion_config)
                reference_matches = True
                log('[CONFIG] 변경된 설치값으로 저장 위치 재계산: 기준 위치 유지')
            except (ValueError, TypeError, KeyError) as error:
                _state_config_unresolved = True
                log('[CONFIG] 저장 위치 변환 대기: ' + str(error))

        with state_lock:
            for k, v in (data.get('positions', {}) if reference_matches else {}).items():
                mid = int(k)
                if (mid in current_positions and isinstance(v, (int, float)) and not isinstance(v, bool)
                        and math.isfinite(v) and 0 <= v <= 100):
                    current_positions[mid] = float(v)
                    restored_position_ids.add(mid)

            counts = data.get('local_counts')
            if reference_matches and isinstance(counts, dict):
                local_counts.update(copy.deepcopy(counts))

            saved_targets = data.get('targets', {})
            for k, v in saved_targets.items():
                mid = int(k)
                if mid in target_positions: target_positions[mid] = max(0.0, min(100.0, float(v)))

            for mid in target_positions:
                if str(mid) not in saved_targets: target_positions[mid] = current_positions[mid]

            presets = data.get('presets', {})
            if not isinstance(presets, dict): presets = {}
            # 저장 대기 중에 전원이 꺼졌거나 재시작됐으면 그 저장은 끝나지 못한 것이다.
            for p in presets.values():
                result = p.get('save_result') if isinstance(p, dict) else None
                if isinstance(result, dict) and result.get('status') == 'pending':
                    p['save_result'] = dict(result, status='failed', reason='restarted')

            loaded_sch = data.get('schedules', {})
            schedules = {str(sid): s for sid, s in loaded_sch.items() if isinstance(s, dict)} if isinstance(loaded_sch, dict) else {}
            raw = data.get('lower_state')
            lower_state = copy.deepcopy(raw) if reference_matches and valid_state(raw) else None
            old_pos = data.get('positions', {}).get(str(CMD_LOWER_B))
            lower_legacy = (reference_matches and 'lower_state' not in data and isinstance(old_pos, (int, float))
                            and not isinstance(old_pos, bool) and math.isfinite(old_pos) and 0 <= old_pos <= 100)

        log(f"상태 로드: 위치={dict(current_positions)}, 프리셋 {len(presets)}개, 스케줄 {len(schedules)}개")
    except Exception as e:
        restored_position_ids.clear()
        local_counts.clear()
        log(f"상태 로드 실패: {e}")
        presets = {}; schedules = {}

def _state_snapshot():
    with motor_lock, state_lock:
        data = {
            'motion_config_id': motion_config.config_id,
            'motion_config': _motion_config_values(motion_config),
            'positions': {str(k): get_raw_position(k) for k in current_positions
                          if k in restored_position_ids or (k in motor_nodes and motor_nodes[k].reference_valid)},
            'targets': {str(k): float(v) for k, v in target_positions.items()},
            'presets': copy.deepcopy(presets), 'schedules': copy.deepcopy(schedules),
            'lower_state': copy.deepcopy(lower_state),
            'local_counts': {},
        }
        for mid, node in motor_nodes.items():
            if not node.reference_valid: continue
            count = node.hal.count
            data['local_counts'][str(mid)] = dict(count=count, geom=geom_id(node.hal.geometry))
            data['positions'][str(mid)] = node.hal.geometry.count_to_percent(count)
        if lower_legacy and lower_state is None: data.pop('lower_state')
        return data


def save_state():
    if _state_config_unresolved and '--initialize-home' not in sys.argv:
        return False  # 복원 불가능한 구형 상태를 0으로 덮어쓰지 않는다.
    with save_lock:
        try:
            data = _state_snapshot()
            tmp_file = STATE_FILE + '.tmp'
            with open(tmp_file, 'w', encoding='utf-8') as f:
                json.dump(data, f, indent=2, ensure_ascii=False)
                f.flush(); os.fsync(f.fileno())
            os.replace(tmp_file, STATE_FILE)
            return True
        except Exception as e:
            log(f"상태 저장 실패: {e}")
            return False

def encode_presets_payload(save_ack=None):
    """
    현재 프리셋 상태를 앱이 쓰는 형식(JSON 배열, UTF-8)으로 인코딩한다.
    이름/아이콘은 파이가 모르는 앱 전용 문자열이라 그대로 보관만 하고 원본을
    돌려준다. 'saved'는 위치가 실제로 CMD_PRESET_SAVE로 캡처된 적 있는지를
    나타낸다(이름/아이콘만 먼저 와서 슬롯 dict가 생긴 경우와 구분하기 위해
    dict에 키가 있는지가 아니라 별도 'position_saved' 플래그로 판단한다).
    이 플래그가 아예 없으면(이 기능 추가 전에 저장된 구버전 state.json)
    'upper' 키 존재 여부로 대신 판단한다 -- 그때는 위치 3개가 항상 같이
    저장됐으므로 안전하게 "저장됨"으로 간주할 수 있다.
    """
    items = []
    with state_lock:
        for slot in (1, 2, 3):
            p = presets.get(str(slot))
            if p:
                position_saved = p.get('position_saved')
                if position_saved is None:
                    position_saved = 'upper' in p
                items.append({
                    'id': slot,
                    'saved': bool(position_saved),
                    'name': p.get('name', ''),
                    'icon': p.get('icon', ''),
                    'upperPosition': app_position_byte(CMD_UPPER, p.get('upper', 0)),
                    'lowerFramePosition': app_position_byte(CMD_LOWER_F, p.get('frame', 0)),
                    'lowerBlindPosition': app_position_byte(CMD_LOWER_B, p.get('blind', 0)),
                })
                result = p.get('save_result')
                if isinstance(result, dict):
                    items[-1]['saveResult'] = {'req': result.get('req'), 'status': result.get('status'),
                                               'reason': result.get('reason', '')}
            else:
                items.append({
                    'id': slot, 'saved': False, 'name': '', 'icon': '',
                    'upperPosition': 0, 'lowerFramePosition': 0, 'lowerBlindPosition': 0,
                })
    if save_ack is not None: items.append(dict(id=0, saveAck=save_ack))
    return json.dumps(items).encode('utf-8')


def preset_saved_positions(p):
    """위치가 실제로 저장된 프리셋이면 (상단, 프레임, 하단) raw %, 아니면 None.
    이름/아이콘만 있거나 저장이 실패해 결과만 남은 슬롯을 0,0,0으로 실행하지 않게 한다."""
    if not isinstance(p, dict): return None
    saved = p.get('position_saved')
    if saved is None: saved = 'upper' in p  # 플래그 도입 전 state.json
    if not saved: return None
    try:
        values = tuple(float(p[key]) for key in ('upper', 'frame', 'blind'))
    except (KeyError, TypeError, ValueError):
        return None
    if not all(math.isfinite(v) for v in values): return None
    upper, frame, blind = (max(0.0, min(100.0, v)) for v in values)
    # 하단 블라인드는 Nano에 정수 %로 내림 전달된다. 저장된 값이 17.98처럼 정수 바로
    # 아래면 17로 내려가 저장 위치보다 1% 덜 내려가므로 가장 가까운 정수로 보낸다.
    return upper, frame, float(math.floor(blind + 0.5))

def read_presets_callback():
    return encode_presets_payload()

_preset_notify_seq = 0

def notify_presets_updated(save_ack=None):
    with preset_notify_lock:
        return _notify_presets_updated(save_ack)


def _notify_presets_updated(save_ack=None):
    """프리셋이 바뀔 때마다(위치가 CMD_PRESET_SAVE로 저장되거나, 이름/아이콘이
    on_preset_write로 갱신될 때) 호출 -- 연결된 앱이 있으면 Notify로 최신
    목록을 보낸다. 스케줄과 동일하게 MSG_PRESET_NOTIFY_START/CHUNK/END
    프레이밍으로 잘게 나눠 보낸다(BLE Notify는 MTU를 넘으면 그냥 잘려서
    나가버리므로 청크로 나누는 게 유일하게 신뢰할 수 있는 방법)."""
    global _preset_notify_seq
    if preset_char is None: return
    try:
        payload = encode_presets_payload(save_ack)
        total_len = len(payload)

        with state_lock:
            _preset_notify_seq = (_preset_notify_seq + 1) & 0xffff
            seq = _preset_notify_seq

        start_frame = bytes([
            MSG_PRESET_NOTIFY_START,
            total_len & 0xff, (total_len >> 8) & 0xff,
            seq & 0xff, (seq >> 8) & 0xff,
        ])
        preset_char.set_value(list(start_frame))

        for i in range(0, total_len, PRESET_NOTIFY_CHUNK_SIZE):
            chunk = payload[i:i + PRESET_NOTIFY_CHUNK_SIZE]
            preset_char.set_value(list(bytes([MSG_PRESET_NOTIFY_CHUNK]) + chunk))

        preset_char.set_value([MSG_PRESET_NOTIFY_END])
    except Exception as e:
        log(f"프리셋 Notify 갱신 실패: {e}")

def encode_position_payload():
    """
    실제 엔코더 위치를 안전 여유를 제외한 앱 좌표의 고정 3바이트로 보낸다.
    [상단, 하단프레임, 하단블라인드]. 내부 저장값과 충돌 계산은 창 기준이다.
    """
    with state_lock:
        return [app_position_byte(mid, get_raw_position(mid))
                for mid in (CMD_UPPER, CMD_LOWER_F, CMD_LOWER_B)]

def read_position_callback():
    """current_positions가 바뀌었을 때만 호출 — 연결된 앱이 있으면 Notify로
    실시간 갱신을 보낸다. 구독 중인 클라이언트가 없어도 안전하게 무시된다."""
    return encode_position_payload()

def notify_position_updated():
    if position_char is None: return
    try:
        position_char.set_value(encode_position_payload())
    except Exception as e:
        log(f"실시간 위치 Notify 갱신 실패: {e}")

# ==========================================
# 설치값 채널 (INSTALL_CONFIG_CHAR_UUID)
# ==========================================
def encode_install_config_payload(status=None):
    """[0x71][지금 적용된 높이 u16 LE][입력 가능 최소 높이 u16 LE][상태][안전거리 u16 LE].
    높이 0 = 미설정, 최소 높이 0 = 모름(본체 높이/안전거리 미입력), 안전거리 0 = 미입력.
    안전거리는 v3.5에서 뒤에 덧붙였다(구버전 앱은 앞 5바이트만 읽으므로 호환)."""
    config = motion_config
    height = config.height_mm
    height_mm = 0 if height is None else max(1, min(0xFFFF, int(round(height))))
    if config.lower_body_height_mm is None or config.safety_gap_mm is None:
        minimum = 0
    else:
        # MotionConfig는 height_mm > 본체 높이 + 2 × 안전거리(초과)를 요구한다.
        minimum = min(0xFFFF, int(math.floor(config.lower_body_height_mm + 2 * config.safety_gap_mm)) + 1)
    if status is None:
        status = CONFIG_STATUS_UNSET if height is None else CONFIG_STATUS_OK
    gap = config.safety_gap_mm
    gap_mm = 0 if gap is None else max(1, min(0xFFFF, int(round(gap))))
    return [MSG_CONFIG_NOTIFY_STATUS, height_mm & 0xFF, (height_mm >> 8) & 0xFF,
            minimum & 0xFF, (minimum >> 8) & 0xFF, status, gap_mm & 0xFF, (gap_mm >> 8) & 0xFF]

def notify_install_config(status=None):
    if install_config_char is None: return
    try:
        install_config_char.set_value(encode_install_config_payload(status))
    except Exception as e:
        log(f"설치값 Notify 갱신 실패: {e}")

def _read_config_comment():
    """앱 경로로 저장할 때 파일의 설명(_comment)이 지워지지 않게 기존 값을 읽는다."""
    try:
        with open(MOTION_CONFIG_PATH, 'rb') as source:
            raw = source.read()
        if raw.startswith(b'\xef\xbb\xbf'): raw = raw[3:]
        data = json.loads(raw.decode('utf-8'))
        return data.get('_comment') if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None

def _apply_window_height(height_mm):
    """앱에서 받은 창문 높이를 적용하고 결과를 Notify한다(별도 스레드에서 실행)."""
    with install_config_job_lock:
        values = _motion_config_values(motion_config)
        values['height_mm'] = height_mm
        comment = _read_config_comment()
        if comment is not None:
            values = dict(_comment=comment, **values)
        try:
            apply_motion_config(values, persist=True)
            status = CONFIG_STATUS_OK
            log(f'[CONFIG] 앱에서 창문 높이 변경: {height_mm}mm')
        except ValueError as error:
            status = CONFIG_STATUS_REJECTED
            log(f'[CONFIG] 앱 창문 높이 거부 ({height_mm}mm): {error}')
        except Exception as error:
            status = CONFIG_STATUS_ERROR
            log(f'[CONFIG] 앱 창문 높이 적용 실패 ({height_mm}mm): {error}')
        # 실패여도 지금 실제로 적용된 값을 보낸다(규격서 3.6절).
        notify_install_config(status)

# ==========================================
# 위치 오차 보정 (원점 재설정)
# ==========================================
def notify_calibration(op, result):
    if install_config_char is None: return
    try:
        install_config_char.set_value([MSG_CALIB_NOTIFY, op & 0xFF, 1 if calibration_active else 0, result])
    except Exception as e:
        log(f"보정 상태 Notify 실패: {e}")

def _calibration_ready():
    return (motion_config.ready and not local_fault and not _config_updating
            and all(mid in motor_nodes for mid in (CMD_UPPER, CMD_LOWER_F))
            and all(n.reference_valid for n in motor_nodes.values())
            and (link_ready or LOCAL_ONLY))

def _stop_calibration_lower():
    global calibration_lower_deadline
    if calibration_lower_deadline is not None:
        calibration_lower_deadline = None
        if not LOCAL_ONLY: xbee_fwd(CMD_CALIB_JOG, DIR_STOP)

def _stop_calibration_jogs(except_axis=None):
    for mid, node in list(motor_nodes.items()):
        if mid != except_axis and node.mode == 3:
            node._stop_calibration_jog()
    if except_axis != CMD_LOWER_B:
        _stop_calibration_lower()

def _service_calibration_lower():
    """모터 루프에서 호출: 앱의 반복 이동 명령이 끊기면 하단에도 정지를 보낸다.
    (Nano도 자체 데드맨이 있지만, 연결이 살아 있으면 더 빨리 멈추게 한다.)"""
    deadline = calibration_lower_deadline
    if deadline is not None and time.monotonic() > deadline:
        with calibration_lock:
            if calibration_lower_deadline is not None and time.monotonic() > calibration_lower_deadline:
                log('[CALIB] 하단 원단 보정 이동 정지: 데드맨 시간 초과')
                _stop_calibration_lower()

def calibration_enter():
    global calibration_active
    with calibration_lock:
        if not _calibration_ready():
            log('[CALIB] 보정 모드 진입 거부: 설치값/기준 위치/하단 동기화 확인')
            notify_calibration(MSG_CALIB_ENTER, CALIB_RESULT_NOT_READY)
            return False
        # 진행 중인 모든 이동을 멈춘 뒤 보정 모드로 들어간다.
        handle_command(CMD_STOP, 0, source="CALIB")
        calibration_active = True
        log('[CALIB] 위치 오차 보정 모드 진입')
        notify_calibration(MSG_CALIB_ENTER, CALIB_RESULT_OK)
        return True

def calibration_exit(op=0, notify=True):
    global calibration_active
    with calibration_lock:
        was_active = calibration_active
        _stop_calibration_jogs()
        calibration_active = False
        if was_active: log('[CALIB] 위치 오차 보정 모드 해제')
        if notify: notify_calibration(op, CALIB_RESULT_OK)

def calibration_jog(axis, direction):
    """축 하나만 움직인다. 같은 명령이 반복되면 데드맨 시간만 연장한다."""
    global calibration_lower_deadline
    if direction not in (DIR_STOP, DIR_UP, DIR_DOWN) or axis not in (CMD_UPPER, CMD_LOWER_F, CMD_LOWER_B):
        return False
    with calibration_lock:
        if not calibration_active:
            notify_calibration(MSG_CALIB_JOG, CALIB_RESULT_NOT_ACTIVE)
            return False
        if calibration_origin_busy:
            return False
        now = time.monotonic()
        _stop_calibration_jogs(except_axis=axis if direction != DIR_STOP else None)
        if direction == DIR_STOP:
            return True
        if not _calibration_ready():
            return False
        if axis == CMD_LOWER_B:
            if LOCAL_ONLY: return False
            calibration_lower_deadline = now + CALIBRATION_HOLD_TIMEOUT_SECONDS
            return xbee_fwd(CMD_CALIB_JOG, direction)
        node = motor_nodes[axis]
        with motor_lock:
            if node.mode != 3 or node.dir != direction:
                node.rev += 1
                node.mode = 3; node.dir = direction; node.group_up = None
                node.calib_count = node.hal.count; node.calib_change_t = now
                with state_lock:
                    manual_directions[axis] = direction
            node.calib_deadline = now + CALIBRATION_HOLD_TIMEOUT_SECONDS
        return True

def _finish_lower_rehome(data):
    """원점 재설정 apply에 대한 Nano 응답 처리. 구버전 Nano는 rehome을 무시하고
    기존 카운트를 돌려주므로 카운트가 0인지 확인한다."""
    global lower_rehome_pending
    lower_rehome_pending = False
    if data.get('count') != 0:
        log(f"[CALIB] Nano가 하단 원점 재설정을 반영하지 않음(count={data.get('count')}): lower_body.py 버전 확인")

def calibration_set_origin():
    """세 축의 현재 위치를 카운트 0(=0%, 맨 위)으로 등록한다. 프리셋은 유지."""
    global calibration_origin_busy
    with calibration_lock:
        if not calibration_active:
            notify_calibration(MSG_CALIB_SET_ORIGIN, CALIB_RESULT_NOT_ACTIVE)
            return False
        if calibration_origin_busy:
            return False
        if not _calibration_ready():
            notify_calibration(MSG_CALIB_SET_ORIGIN, CALIB_RESULT_NOT_READY)
            return False
        calibration_origin_busy = True
    try:
        return _calibration_set_origin()
    finally:
        calibration_origin_busy = False

def _calibration_origin_count(mid, node):
    """원점 등록 시 각 축에 넣을 카운트. 상단 블라인드와 하단 블라인드는 맨 위(카운트 0)다.
    하단 프레임은 상단 블라인드 끝에서 안전거리(safety_gap_mm)만큼 떨어진 위치, 즉 앱의 프레임
    0% 위치를 기준으로 맞춘다(안전거리 값은 바꾸지 않는다). 사용자는 프레임을 그 간격만큼 띄워
    놓고 '기준 설정 완료'를 누른다."""
    if mid != CMD_LOWER_F:
        return 0
    return node.hal.geometry.percent_to_count(app_to_raw_position(CMD_LOWER_F, 0.0))

def _calibration_set_origin():
    # Nano 재동기화를 기다리는 동안 calibration_lock을 잡고 있지 않는다
    # (BLE 콜백/연결 끊김 처리가 그동안 막히지 않게). 이동 명령은 busy 플래그로 거부된다.
    global lower_state, lower_rehome_pending, calibration_active
    _stop_calibration_jogs()
    handle_command(CMD_STOP, 0, source="CALIB")
    # 정지 직후의 관성 펄스까지 센 다음 기준 카운트로 맞춘다.
    time.sleep(CALIBRATION_SETTLE_SECONDS)
    with motor_lock:
        for mid, node in motor_nodes.items():
            node.rev += 1
            node.hal.count = _calibration_origin_count(mid, node)
            node.mode = 0; node.dir = DIR_STOP; node.tgt = node.hal.pos
            with state_lock:
                current_positions[mid] = node.hal.pos
                target_positions[mid] = node.hal.pos
                manual_directions[mid] = DIR_STOP
    with state_lock:
        restored_position_ids.update(motor_nodes)
    ok = True
    if not LOCAL_ONLY:
        with link_lock:
            with state_lock:
                if not valid_state(lower_state):
                    ok = False
                else:
                    geometry = motion_config.axis()
                    lower_state = dict(lower_state, count=0, pos=geometry.count_to_percent(0),
                                       moving=False, direction=DIR_STOP, fault='')
                    lower_state.pop('collision_limit', None)
            if ok:
                lower_rehome_pending = True
                invalidate_link()
                request_lower_sync()
        if ok:
            deadline = time.monotonic() + CALIBRATION_LOWER_SYNC_SECONDS
            while time.monotonic() < deadline and (lower_rehome_pending or not link_ready):
                time.sleep(0.05)
            with state_lock:
                ok = (not lower_rehome_pending and link_ready and lower_state is not None
                      and lower_state.get('count') == 0)
    save_state()
    notify_position_updated()
    with calibration_lock:
        if ok: calibration_active = False
    if ok:
        log('[CALIB] 원점 재설정 완료: 세 축 현재 위치 = 0')
        notify_calibration(MSG_CALIB_SET_ORIGIN, CALIB_RESULT_OK)
    else:
        log('[CALIB] 원점 재설정 실패: 하단(Nano) 카운트 0 적용 확인 안 됨')
        notify_calibration(MSG_CALIB_SET_ORIGIN, CALIB_RESULT_ORIGIN_FAILED)
    return ok

def on_install_config_write(value, options):
    """INSTALL_CONFIG_CHAR_UUID(Write) 콜백. 프레이밍은 MSG_CONFIG_* 참고."""
    try:
        data = bytes(value)
        if not data: return
        msg_type = data[0]
        if msg_type == MSG_CONFIG_REQUEST:
            notify_install_config()
            return
        if msg_type == MSG_CONFIG_SET_HEIGHT:
            if len(data) != 3:
                log(f'[CONFIG] 창문 높이 패킷 길이 오류: {len(data)}바이트')
                return
            height_mm = int.from_bytes(data[1:3], 'little')
            if height_mm == 0: return
            # 모터 정지·파일 저장·Nano 재동기화가 BLE 이벤트 루프를 막지 않게 넘긴다.
            threading.Thread(target=_apply_window_height, args=(height_mm,), daemon=True).start()
            return
        if msg_type == MSG_CALIB_ENTER:
            calibration_enter()
            return
        if msg_type == MSG_CALIB_CANCEL:
            calibration_exit(op=MSG_CALIB_CANCEL)
            return
        if msg_type == MSG_CALIB_JOG:
            if len(data) != 3: return
            calibration_jog(data[1], data[2])
            return
        if msg_type == MSG_CALIB_SET_ORIGIN:
            threading.Thread(target=calibration_set_origin, daemon=True).start()
            return
    except Exception as e:
        log(f"설치값 채널 해석 오류: {e}")

# ==========================================
# 5. 시간 동기화 및 스케줄 엔진
# ==========================================
def get_synced_now_epoch():
    """
    BLE로 동기화된 현재 시각(epoch초)을 반환한다. 아직 한 번도 동기화되지
    않았다면(전원이 켜진 이후 앱이 BLE로 시간을 보낸 적이 없다면) None.
    """
    with state_lock:
        if not time_synced or synced_epoch is None or synced_monotonic is None:
            return None
        return synced_epoch + (time.monotonic() - synced_monotonic)

def parse_schedule_time(time_str):
    """"HH:MM" -> (hour, minute). 잘못된 값은 0시 0분으로 보정."""
    try:
        h, m = str(time_str).split(':')
        return max(0, min(23, int(h))), max(0, min(59, int(m)))
    except Exception:
        return 0, 0

def _occurrence_epoch_and_weekday(base_epoch, offset_days, hour, minute):
    with state_lock:
        offset = synced_utc_offset_sec

    if offset is None:
        lt = time.localtime(base_epoch)
        struct = (lt.tm_year, lt.tm_mon, lt.tm_mday + offset_days, hour, minute, 0, 0, 0, -1)
        occ_epoch = time.mktime(struct)
        return occ_epoch, (time.localtime(occ_epoch).tm_wday + 1) % 7

    local_lt = time.gmtime(base_epoch + offset)
    struct = (local_lt.tm_year, local_lt.tm_mon, local_lt.tm_mday + offset_days, hour, minute, 0, 0, 0, 0)
    occ_local_epoch = calendar.timegm(struct)
    occ_epoch = occ_local_epoch - offset
    return occ_epoch, (time.gmtime(occ_local_epoch).tm_wday + 1) % 7

def get_last_occurrence_epoch(schedule, now_epoch):
    """
    지금 시점 기준 "가장 최근에 지나간" 실행 예정 시각(epoch초). 없으면 None.

    days가 비어있으면(반복 요일을 하나도 안 고른 경우) 휴대폰 알람 앱처럼
    "1회성"으로 취급한다 -- 요일 필터 없이 가장 최근에 지난 이 time 하나만
    본다. 다음날 또 실행되지 않게 막는 건 여기가 아니라 실행부(schedule_loop)가
    실행 직후 enabled를 꺼버리는 방식으로 처리한다.
    """
    days = schedule.get('days') or []
    one_time = not days
    hour, minute = parse_schedule_time(schedule.get('time', '00:00'))

    for i in range(0, 8):
        occ_epoch, occ_wday = _occurrence_epoch_and_weekday(now_epoch, -i, hour, minute)
        if occ_epoch > now_epoch: continue
        if one_time or occ_wday in days: return occ_epoch
    return None

def is_schedule_due(schedule, now_epoch):
    """
    지금 실행해야 하는 스케줄인가?
    - 비활성이면 실행 안 함
    - 예정 시각이 SCHEDULE_CATCHUP_WINDOW_SEC보다 오래 지났으면 실행 안 함
      (파이가 재시작/재동기화된 뒤 과거 스케줄을 소급 실행하는 것을 방지)
    - 해당 예정 시각에 대해 이미 실행했으면 실행 안 함 (중복 실행 방지)
    """
    if not schedule.get('enabled', False): return False
    occ = get_last_occurrence_epoch(schedule, now_epoch)
    if occ is None: return False
    if now_epoch - occ > SCHEDULE_CATCHUP_WINDOW_SEC: return False
    last_run = schedule.get('lastRunAt')
    if last_run is not None and last_run >= occ: return False
    return True

def resolve_schedule_positions(schedule):
    pid = schedule.get('presetId')
    if pid is None: return None
    with state_lock: p = copy.deepcopy(presets.get(str(pid)))
    # 이름/아이콘만 있거나 저장에 실패한 슬롯은 0,0,0이 아니라 "대상 없음"으로 본다.
    return preset_saved_positions(p)

def schedule_loop():
    """
    SCHEDULE_CHECK_INTERVAL_SEC(1초)마다 스케줄을 확인해 실행한다. 앱이 BLE로 시간을
    한 번도 보내주지 않았다면(time_synced=False) 아무 것도 하지 않는다 -- RTC가
    없어 부팅 직후 시스템 시각을 신뢰할 수 없기 때문이다. 전원이 꺼졌다 켜지면
    time_synced는 항상 False로 다시 시작하며(메모리 상태라 저장되지 않음),
    앱이 BLE로 다시 연결되어 시간을 보내줘야 스케줄이 재개된다.
    """
    while True:
        time.sleep(SCHEDULE_CHECK_INTERVAL_SEC)
        now_epoch = get_synced_now_epoch()
        if now_epoch is None: continue

        with state_lock: items = list(schedules.items())
        changed = False

        for sid, sched in items:
            try:
                if not is_schedule_due(sched, now_epoch): continue
                pos = resolve_schedule_positions(sched)
                if pos is None:
                    log(f"스케줄 '{sched.get('name', sid)}' 실행 실패 -- 대상 위치 없음(위치가 저장되지 않은 프리셋)")
                    continue

                u, f, b = pos
                log(f"스케줄 실행: '{sched.get('name', sid)}' → 상단={u} 프레임={f} 하단={b}")
                # 이동 명령으로 취급해 진행 중인 프리셋 저장 대기(위치 확인)를 취소시킨다.
                mark_motion_command()
                if not apply_positions_direct(u, f, b): continue

                with state_lock:
                    if sid in schedules:
                        schedules[sid]['lastRunAt'] = now_epoch
                        if not schedules[sid].get('days'):
                            schedules[sid]['enabled'] = False
                changed = True
            except Exception as e:
                log(f"스케줄 '{sid}' 실행 중 오류: {e}")

        if changed:
            save_state()
            notify_schedules_updated()

def encode_schedules_payload():
    """
    현재 파이에 저장된 스케줄 전체 목록을 앱이 쓰는 형식(JSON 배열, UTF-8)으로
    인코딩한다. 앱이 Write로 보내는 형식(ScheduleSyncItem)과 필드를 맞춰서
    id/name/enabled/time/days/presetId만 포함한다 (lastRunAt은 앱 쪽 단위(ms)와
    파이 쪽 단위(초)가 달라 굳이 안 보낸다 -- 실행 여부 판단은 어차피 파이가
    전담한다).
    """
    with state_lock:
        items = [
            {
                'id': s.get('id', sid), 'name': s.get('name', ''), 'enabled': s.get('enabled', False),
                'time': s.get('time', '00:00'), 'days': s.get('days', []),
                'presetId': s.get('presetId'),
            }
            for sid, s in schedules.items()
        ]
        for item, source in zip(items, schedules.values()):
            rev = source.get('revision')
            if type(rev) is int and 0 < rev <= 9007199254740991: item['revision'] = rev
    return json.dumps(items).encode('utf-8')

def read_schedules_callback():
    """SCHEDULE_CHAR_UUID(Read) 콜백. 앱은 연결 직후 이걸로 파이에 저장된
    최신 스케줄 목록을 그대로 가져와 자기 로컬 목록을 덮어쓴다 -- 스케줄의
    진짜 주체는 파이이고, 앱은 그걸 보여주는 창구일 뿐이다."""
    return encode_schedules_payload()

# notify_schedules_updated()가 호출될 때마다 증가하는 일련번호. 연결 직후의
# MSG_SCHED_REQUEST 응답과, 그 직후 사용자가 바로 편집해서 발생하는 응답처럼
# 두 전송이 거의 동시에 나가면 앱에 도착하는 순서가 뒤집힐 수 있다(오래된 게
# 나중에 도착) -- 그러면 최신 값을 옛날 값이 덮어써버린다. START 프레임에
# 이 번호를 실어 보내서, 앱이 "이미 더 최신 걸 받았으면 이건 무시"하도록
# 판단할 수 있게 한다.
_schedule_notify_seq = 0

def notify_schedules_updated():
    with schedule_notify_lock:
        return _notify_schedules_updated()


def _notify_schedules_updated():
    """스케줄이 바뀔 때마다(앱이 Write로 편집했을 때, 스케줄 실행으로
    lastRunAt/enabled가 바뀌었을 때, 앱이 연결 직후 MSG_SCHED_REQUEST를
    보냈을 때) 호출 -- 연결된 앱이 있으면 Notify로 최신 목록을 보낸다.

    한 번의 set_value()로 통째로 안 보내고, MSG_SCHED_NOTIFY_START/CHUNK/END
    프레이밍(Write 방향과 다른 전용 타입 바이트)으로 잘게 나눠 여러 번
    Notify한다. BLE Notify는 Read와 달리 값이 ATT MTU를 넘으면 자동으로
    안 나눠지고 그냥 잘려서 나가버린다 -- MTU를 협상해도(react-native-ble-plx
    기준) 실제 전송 크기에 반영이 안 되는 경우가 있어 신뢰할 수 없었다.
    청크 단위로 쪼개면 MTU 크기와 무관하게 항상 안전하다.
    """
    global _schedule_notify_seq
    if schedule_char is None: return
    try:
        payload = encode_schedules_payload()
        total_len = len(payload)

        with state_lock:
            _schedule_notify_seq = (_schedule_notify_seq + 1) & 0xffff
            seq = _schedule_notify_seq

        start_frame = bytes([
            MSG_SCHED_NOTIFY_START,
            total_len & 0xff, (total_len >> 8) & 0xff,
            seq & 0xff, (seq >> 8) & 0xff,
        ])
        schedule_char.set_value(list(start_frame))

        for i in range(0, total_len, SCHEDULE_NOTIFY_CHUNK_SIZE):
            chunk = payload[i:i + SCHEDULE_NOTIFY_CHUNK_SIZE]
            schedule_char.set_value(list(bytes([MSG_SCHED_NOTIFY_CHUNK]) + chunk))

        schedule_char.set_value([MSG_SCHED_NOTIFY_END])
    except Exception as e:
        log(f"스케줄 Notify 갱신 실패: {e}")

def on_schedule_write(value, options):
    """
    SCHEDULE_CHAR_UUID(Write) 콜백. 앱이 연결 직후(그리고 스케줄이 바뀔 때마다)
    시간 동기화 패킷과 전체 스케줄 목록을 이 채널로 보낸다. 프레이밍은
    MSG_* 상수 참고.
    """
    global time_synced, synced_epoch, synced_monotonic, synced_utc_offset_sec, schedules, _schedule_sync_expected_len
    try:
        data = bytes(value)
        if len(data) < 1: return
        msg_type, payload = data[0], data[1:]

        if msg_type == MSG_TIME_SYNC:
            if len(payload) not in (4, 6):
                log(f"시간 동기화 패킷 길이 오류: {len(payload)}바이트")
                return
            epoch = int.from_bytes(payload[:4], 'little')
            # 6바이트 버전: 뒤 2바이트는 앱의 UTC 오프셋(분, signed int16 LE).
            # 4바이트만 온 구버전 앱과의 호환을 위해 없으면 None으로 둔다.
            offset_minutes = None
            if len(payload) >= 6:
                raw16 = int.from_bytes(payload[4:6], 'little')
                offset_minutes = raw16 - 0x10000 if raw16 >= 0x8000 else raw16

            with state_lock:
                synced_epoch = epoch
                synced_monotonic = time.monotonic()
                time_synced = True
                if offset_minutes is not None:
                    synced_utc_offset_sec = offset_minutes * 60

            readable = time.strftime('%Y-%m-%d %H:%M:%S', time.gmtime(epoch))
            offset_desc = f"UTC{offset_minutes / 60:+.1f}h" if offset_minutes is not None else "오프셋 없음(파이 시스템 타임존)"
            log(f"앱 시간 동기화 완료: {readable} UTC (epoch={epoch}, {offset_desc}) — 스케줄 활성화")
            return

        if msg_type == MSG_SCHED_START:
            exp_len = int.from_bytes(payload[:2], 'little') if len(payload) >= 2 else None
            with state_lock:
                _schedule_sync_buffer.clear()
                _schedule_sync_expected_len = exp_len
            return

        if msg_type == MSG_SCHED_CHUNK:
            with state_lock:
                _schedule_sync_buffer.extend(payload)
            return

        if msg_type == MSG_SCHED_END:
            with state_lock:
                raw = bytes(_schedule_sync_buffer)
                exp_len = _schedule_sync_expected_len
                _schedule_sync_buffer.clear()
                _schedule_sync_expected_len = None

            if exp_len is not None and len(raw) != exp_len:
                log(f"스케줄 동기화 길이 불일치 (기대 {exp_len}B, 수신 {len(raw)}B) — 폐기")
                return

            try:
                items = json.loads(raw.decode('utf-8'))
                if not isinstance(items, list): raise ValueError("스케줄 목록이 배열이 아님")

                new_schedules = {}
                # 잠금 밖에서 미리 구한다(get_synced_now_epoch도 state_lock을 잡는다).
                now_epoch = get_synced_now_epoch()
                with state_lock:
                    for item in items:
                        if not isinstance(item, dict): continue
                        sid = str(item.get('id', '') or '')
                        if not sid: continue
                        existing = schedules.get(sid)
                        days = [int(d) for d in (item.get('days') or []) if isinstance(d, (int, float)) and 0 <= int(d) <= 6]
                        revision = item.get('revision')
                        if revision is not None and (type(revision) is not int or not 0 < revision <= 9007199254740991):
                            raise ValueError('invalid schedule revision')
                        old_revision = existing.get('revision') if existing else None
                        if old_revision is not None and (revision is None or revision <= old_revision):
                            new_schedules[sid] = copy.deepcopy(existing)
                            continue
                        ex_last = existing.get('lastRunAt') if existing else None
                        in_last = None

                        if ex_last is None: eff_last = in_last
                        elif in_last is None: eff_last = ex_last
                        else: eff_last = max(ex_last, in_last)

                        in_en = bool(item.get('enabled', False))
                        edited = existing is not None and any((
                            item.get('time', '00:00') != existing.get('time', '00:00'),
                            days != existing.get('days', []), item.get('presetId') != existing.get('presetId')))
                        new_revision = revision is not None and revision > (existing.get('revision', 0) if existing else 0)
                        rearmed = not days and in_en and existing is not None and existing.get('enabled') is False and (edited or new_revision)
                        if rearmed: eff_last = None
                        stale_one_time = (
                            not days and existing is not None and existing.get('enabled') is False
                            and ex_last is not None and in_en and not rearmed
                            and (in_last is None or in_last <= ex_last)
                        )
                        fin_en = False if stale_one_time else in_en
                        # 새로 만들었거나, 꺼져 있던 것을 켰거나, 시각·요일·프리셋을 바꾼 예약은
                        # 지금을 마지막 실행 시각으로 기록해 "방금 지나간" 예정 시각을 건너뛴다.
                        # 그대로 두면 예정 시각 SCHEDULE_CATCHUP_WINDOW_SEC(2분) 안에 만들거나 켠
                        # 예약이 그 자리에서 바로 실행된다(휴대폰 알람은 지난 시각이면 다음 날 울린다).
                        # 파이 재시작·시간 재동기화로 놓친 예약은 이 경로를 거치지 않으므로
                        # 2분 소급 실행은 그대로 동작한다.
                        armed = fin_en and (existing is None or existing.get('enabled') is False or edited)
                        if armed and now_epoch is not None:
                            eff_last = now_epoch if eff_last is None else max(eff_last, now_epoch)

                        new_schedules[sid] = {
                            'id': sid, 'name': item.get('name', ''), 'enabled': fin_en,
                            'time': item.get('time', '00:00'), 'days': days,
                            'presetId': item.get('presetId'), 'lastRunAt': eff_last,
                        }
                        saved_revision = revision if revision is not None else existing.get('revision') if existing else None
                        if saved_revision is not None: new_schedules[sid]['revision'] = saved_revision
                    schedules = new_schedules

                save_state()
                notify_schedules_updated()
                log(f"스케줄 동기화 완료: {len(new_schedules)}개")
            except Exception as e:
                log(f"스케줄 동기화 파싱 실패: {e}")
            return

        if msg_type == MSG_SCHED_REQUEST:
            # 앱이 연결 직후(Notify 구독을 마친 다음) 보낸다 -- 현재 저장된
            # 스케줄 전체 목록을 그대로 청크 Notify로 돌려준다.
            notify_schedules_updated()
            return

        log(f"알 수 없는 스케줄 메시지: 0x{msg_type:02x}")
    except Exception as e:
        log(f"스케줄 채널 처리 오류: {e}")

def on_preset_write(value, options):
    """
    PRESET_CHAR_UUID(Write) 콜백. 앱이 프리셋 이름/아이콘을 바꿔 저장할 때마다
    이 채널로 바뀐 슬롯(들)만 배열로 보낸다 -- 스케줄과 달리 통째로 교체하지
    않고 배열에 담긴 id만 병합한다(다른 슬롯은 그대로 유지). 위치값은 이
    채널로 오지 않는다 -- 그건 여전히 CMD_PRESET_SAVE(현재 모터 위치
    스냅샷)로만 갱신되므로, 여기서는 기존 위치 필드를 그대로 보존한 채
    이름/아이콘만 병합한다. 프레이밍은 MSG_PRESET_* 상수 참고(스케줄과
    동일한 START/CHUNK/END 패턴).
    """
    global presets, _preset_sync_expected_len
    try:
        data = bytes(value)
        if len(data) < 1: return
        msg_type, payload = data[0], data[1:]

        if msg_type == MSG_PRESET_SAVE_CHECKED:
            if len(payload) != 8: return
            req = int.from_bytes(payload[:4], 'little'); slot = payload[4]; expected = tuple(payload[5:8])
            fingerprint = (slot, expected)
            with preset_save_lock:
                old = _preset_save_cache.get(req)
                if old is not None:
                    ack = old[1] if old[0] == fingerprint else dict(req=req, ok=False, reason='conflicting_request')
                else:
                    result = _dispatch(_capture_preset, slot, expected)
                    ok, reason = result if isinstance(result, tuple) else (False, 'interrupted')
                    ack = dict(req=req, ok=bool(ok), reason=reason)
                    if len(_preset_save_cache) >= 32: _preset_save_cache.pop(next(iter(_preset_save_cache)))
                    _preset_save_cache[req] = (fingerprint, ack)
            notify_presets_updated(save_ack=ack)
            return

        if msg_type == MSG_PRESET_START:
            exp_len = int.from_bytes(payload[:2], 'little') if len(payload) >= 2 else None
            with state_lock:
                _preset_sync_buffer.clear()
                _preset_sync_expected_len = exp_len
            return

        if msg_type == MSG_PRESET_CHUNK:
            with state_lock:
                _preset_sync_buffer.extend(payload)
            return

        if msg_type == MSG_PRESET_END:
            with state_lock:
                raw = bytes(_preset_sync_buffer)
                exp_len = _preset_sync_expected_len
                _preset_sync_buffer.clear()
                _preset_sync_expected_len = None

            if exp_len is not None and len(raw) != exp_len:
                log(f"프리셋 동기화 길이 불일치 (기대 {exp_len}B, 수신 {len(raw)}B) — 폐기")
                return

            try:
                items = json.loads(raw.decode('utf-8'))
                if isinstance(items, dict) and items.get('op') == 'save':
                    request_preset_save(items)
                    return
                if not isinstance(items, list): raise ValueError("프리셋 목록이 배열이 아님")

                with state_lock:
                    for item in items:
                        try:
                            slot = int(item.get('id'))
                        except (TypeError, ValueError):
                            continue
                        if slot < 1 or slot > MAX_PRESETS: continue
                        p_num = str(slot)
                        existing = presets.get(p_num, {})
                        presets[p_num] = {
                            **existing,
                            'name': str(item.get('name', ''))[:20],
                            'icon': str(item.get('icon', ''))[:40],
                        }

                save_state()
                notify_presets_updated()
                log(f"프리셋 이름/아이콘 동기화 완료: {len(items)}개")
            except Exception as e:
                log(f"프리셋 동기화 파싱 실패: {e}")
            return

        if msg_type == MSG_PRESET_REQUEST:
            # 앱이 연결 직후(Notify 구독을 마친 다음) 보낸다 -- 현재 저장된
            # 프리셋 전체 목록을 그대로 청크 Notify로 돌려준다.
            notify_presets_updated()
            return

        log(f"알 수 없는 프리셋 메시지: 0x{msg_type:02x}")
    except Exception as e:
        log(f"프리셋 채널 처리 오류: {e}")

# ==========================================
# 6. 하드웨어 모터 & 엔코더 제어
# ==========================================
class TB6612FNGLinux:
    def __init__(self, pwm_pin, in1_pin, in2_pin):
        self.pwm = PWMOutputDevice(pwm_pin, frequency=LOCAL_MOTOR_PWM_HZ)
        self.in1 = DigitalOutputDevice(in1_pin)
        self.in2 = DigitalOutputDevice(in2_pin)

    def forward(self, speed):
        self.in1.on(); self.in2.off()
        self.pwm.value = min(max(speed, 0), 1.0)

    def backward(self, speed):
        self.in1.off(); self.in2.on()
        self.pwm.value = min(max(speed, 0), 1.0)

    def stop(self):
        self.in1.off(); self.in2.off(); self.pwm.value = 0

def build_local_geometry(motor_id):
    """상단 끝 x_t와 하단 프레임 x_b를 같은 창 기준 좌표계로 구성한다."""
    physical_collision_enabled()
    if MIN_BLIND_GAP_MM is not None:
        import math
        if (REFERENCE_LENGTH_MM is None or not math.isfinite(MIN_BLIND_GAP_MM)
                or not 0 <= MIN_BLIND_GAP_MM < REFERENCE_LENGTH_MM):
            raise ValueError("간격 제한에는 유효한 L 및 0 <= 최소간격 < L이 필요합니다")
    if motor_id == CMD_UPPER:
        return AxisGeometry(UPPER_TOTAL_PULSES, REFERENCE_LENGTH_MM,
                            UPPER_DRUM_RADIUS_MM, UPPER_PULSES_PER_REV,
                            UPPER_HOME_MM, 0.0, UPPER_MAX_TRAVEL_MM)
    if motor_id != CMD_LOWER_F:
        raise ValueError("로컬 거리 계산은 상단 블라인드와 하단 프레임만 지원합니다")
    if FRAME_MAX_TRAVEL_MM is not None and REFERENCE_LENGTH_MM is None:
        raise ValueError("프레임 이동 범위를 설정하려면 L을 먼저 측정해야 합니다")
    minimum = (REFERENCE_LENGTH_MM - FRAME_MAX_TRAVEL_MM
               if FRAME_MAX_TRAVEL_MM is not None else 0.0)
    return AxisGeometry(FRAME_TOTAL_PULSES, REFERENCE_LENGTH_MM,
                        FRAME_DRUM_RADIUS_MM, FRAME_PULSES_PER_REV,
                        FRAME_HOME_MM, minimum, REFERENCE_LENGTH_MM)


def get_blind_gap():
    """d=x_b-x_t. 음수는 겹침 상태이므로 0으로 잘라 숨기지 않는다."""
    upper = motor_nodes.get(CMD_UPPER)
    frame = motor_nodes.get(CMD_LOWER_F)
    if upper is None or frame is None:
        return None
    # lower_body의 모터는 천의 전개량이며 여기의 x_b(프레임 위치)가 아니다.
    return frame.hal.position_units - upper.hal.position_units


def physical_collision_enabled():
    vals = (FRAME_BODY_THICKNESS_MM, LOWER_END_BAR_THICKNESS_MM,
            BOTTOM_CLEARANCE_MM, LOWER_PHYSICAL_HOME_OFFSET_MM)
    if all(v is None for v in vals): return False
    if any(v is None for v in vals) or REFERENCE_LENGTH_MM is None:
        raise ValueError('physical collision limits require L and all four measured dimensions')
    for val in (*vals, FRAME_REFERENCE_OFFSET_MM, REFERENCE_LENGTH_MM):
        if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(val):
            raise ValueError('physical collision dimensions must be finite numbers')
    if REFERENCE_LENGTH_MM <= 0 or any(v < 0 for v in vals[:3]):
        raise ValueError('invalid physical collision dimensions')
    return True


def get_safe_bottom_limit(frame_percent=None):
    if not physical_collision_enabled(): return 100.0
    meta = lower_axis_meta; frame = motor_nodes.get(CMD_LOWER_F)
    if not link_ready or meta is None or frame is None or not frame.reference_valid: return None
    if meta['units'] != 'mm' or frame.hal.geometry.units != 'mm': return None
    y = frame.hal.position_units if frame_percent is None else frame.hal.geometry.percent_to_position(frame_percent)
    available = (REFERENCE_LENGTH_MM - y - FRAME_REFERENCE_OFFSET_MM - FRAME_BODY_THICKNESS_MM
                 - LOWER_END_BAR_THICKNESS_MM - BOTTOM_CLEARANCE_MM - LOWER_PHYSICAL_HOME_OFFSET_MM)
    return min(meta['maximum'] / meta['length'] * 100.0, available / meta['length'] * 100.0)


def get_local_frame_limit():
    """하단 원단을 제외한 프레임 최대 하강 위치(%). 본체의 바닥 여유는 유지한다."""
    if not physical_collision_enabled(): return 100.0
    frame = motor_nodes.get(CMD_LOWER_F)
    if frame is None or not frame.reference_valid or frame.hal.geometry.units != 'mm': return None
    geometry = frame.hal.geometry
    maximum = min(geometry.maximum, REFERENCE_LENGTH_MM - FRAME_REFERENCE_OFFSET_MM
                  - FRAME_BODY_THICKNESS_MM - LOWER_END_BAR_THICKNESS_MM - BOTTOM_CLEARANCE_MM)
    if maximum < geometry.minimum: return None
    # 가장 가까운 펄스로 반올림하여 바닥 한계를 넘지 않도록 안쪽 펄스를 쓴다.
    count = int(math.floor((maximum - geometry.home) / geometry.units_per_pulse))
    return geometry.count_to_percent(count)


def _refresh_collision_limit():
    if LOCAL_ONLY: return True
    if not physical_collision_enabled(): return True
    # 모터 루프는 송신/응답 대기를 하지 않는다. 통신 담당을 깨우기만 한다.
    collision_wake.set()
    return link_ready and lower_axis_meta is not None


def _collision_session():
    return link_session, link_generation, link_boot, link_geom


def _collision_job_goal(job, data):
    if job['cmd'] in (CMD_LOWER_B, CMD_ALL): return float(job['val'])
    if job['cmd'] in (CMD_DIR_LOWER_B, CMD_DIR_ALL):
        return 100.0 if job['val'] in (DIR_DOWN, DIR_TOGGLE_DOWN) else 0.0
    return float(data['pos'])


def _is_manual_lower_down(cmd, val):
    return cmd in (CMD_DIR_LOWER_B, CMD_DIR_ALL) and val == DIR_DOWN


def _collision_request():
    """현재 기구/명령으로 가능한 제한. 실제 원단과 요청 목표보다 과도하게 감지 않는다."""
    global collision_descent_cap
    if not link_ready or lower_axis_meta is None: return None
    with motor_lock:
        frame = motor_nodes.get(CMD_LOWER_F)
        cap = get_safe_bottom_limit()
        if frame is None or cap is None: return None
        with state_lock: data = copy.deepcopy(lower_state)
        if not valid_state(data) or data['geom'] != link_geom: return None
        session = _collision_session()
        report = link_last_report
        wire = max(0, min(100, int(math.floor(cap + 1e-9))))
        frame_descending = frame.mode == 2 and frame.dir == DIR_DOWN
        lower_pos = float(data['pos'])
        with collision_lock:
            collision_jobs[:] = [job for job in collision_jobs
                                 if job['session'] == session and job['epoch'] == stop_epoch
                                 and job['generation'] == collision_job_generation]
            job = collision_jobs[0] if collision_jobs else None
            goal = _collision_job_goal(job, data) if job is not None else collision_lower_goal
            generation = collision_job_generation
            reserved = (collision_pending['cap'] if collision_pending is not None
                        and collision_pending['session'] == session else collision_applied)
            queued_down = job is not None and _is_manual_lower_down(job['cmd'], job['val'])
            running_down = (collision_lower_down_report is not None
                            and ((data.get('moving') and data.get('direction') == DIR_DOWN)
                                 or not newer(report, collision_lower_down_report)))
            if frame.mode != 0 and not frame_descending:
                collision_descent_cap = None
            if frame_descending and collision_descent_cap is None and (queued_down or running_down):
                # 프레임과 원단에 남은 물리 거리를 절반씩 배정한다.
                # 같은 하강 중에는 더 좁은 상한만 적용한다. 한 축이 먼저 멈춰도 예약을 유지한다.
                midpoint = (lower_pos + cap - JOINT_DESCENT_CLEARANCE_PERCENT) / 2
                collision_descent_cap = max(0, min(wire, int(math.floor(midpoint + 1e-9))))
            if collision_descent_cap is not None:
                collision_descent_cap = min(wire, collision_descent_cap)
                return dict(session=session, data=data, report=report, wire=collision_descent_cap,
                            frame=frame, generation=generation, joint_descent=True)
            if frame_descending and collision_lower_down_report is not None and job is None and not running_down:
                goal = None
        needed = max(lower_pos, lower_pos if goal is None else goal)
        expanding = goal is not None and (reserved is None or goal > reserved + 1e-9)
        if frame_descending and not expanding:
            # 수동 하강도 원단의 실제 길이를 먼저 예약한다. 현재 프레임
            # 위치의 정수 % 상한을 계속 따라가면 1%마다 ACK 대기로 멈춘다.
            wire = min(wire, max(0, min(100, int(math.ceil(needed - 1e-9)))))
            if reserved is not None:
                wire = min(wire, reserved)
        elif frame.mode == 1 and frame.tgt > frame.hal.precise_pos:
            target_cap = get_safe_bottom_limit(frame.tgt)
            if target_cap is None: return None
            # 원단이 정지해 있으면 현재 길이까지 제한해 넉넉한 이동 구간을 확보한다.
            # 전개 목표가 있으면 그 길이도 남겨 두어 원단의 정상 조작을 보존한다.
            target_wire = min(wire, max(0, int(math.floor(target_cap + 1e-9))))
            if expanding:
                # 원단 연속 전개도 작은 목표마다 거래하지 않도록 목적지의 전체 여유를 연다.
                wire = target_wire
            elif reserved is not None and reserved <= target_wire:
                wire = min(wire, reserved)
            else:
                # 목표 한계까지 한 번에 좁히지 않는다. 지금 원단 길이로 먼저 제한해 그만큼
                # 프레임을 내리고, 원단이 올라갈수록 제한을 좁혀 따라간다. 원단이 멈춰 있을 때
                # 목표 한계로 좁혀 두면 이후 원단을 올려도 그 한계까지 프레임이 기다리게 된다.
                wire = min(wire, max(0, min(100, int(math.ceil(needed - 1e-9)))))
        elif not frame_descending and not expanding and reserved is not None:
            # 짧은 목표 사이의 IDLE도 예약을 유지한다. 원단 전개 요청이 올 때만 완화한다.
            wire = min(wire, reserved)
        return dict(session=session, data=data, report=report, wire=wire,
                    frame=frame, generation=generation, joint_descent=False)


def _cancel_collision_jobs():
    global collision_job_generation, collision_lower_goal, collision_toggle
    global collision_lower_down_report, collision_descent_cap
    with collision_lock:
        collision_job_generation += 1
        collision_jobs.clear()
        collision_lower_goal = None
        collision_lower_down_report = None
        collision_descent_cap = None
        collision_toggle = None
    collision_wake.set()


def _queue_collision_command(cmd, val):
    global collision_job_generation, collision_toggle
    global collision_lower_down_report, collision_descent_cap
    with collision_lock:
        if not _cmd_current(): return False
        collision_job_generation += 1
        collision_toggle = None
        if not _is_manual_lower_down(cmd, val):
            collision_lower_down_report = None
            collision_descent_cap = None
        epoch = getattr(_cmd_ctx, 'epoch', None)
        job = dict(cmd=cmd, val=val, session=_collision_session(), epoch=stop_epoch if epoch is None else epoch,
                   generation=collision_job_generation)
        # 아직 송신하지 않은 구동 명령은 최신 사용자 의도로 대체한다. 토글은 별도 즉시 송신한다.
        collision_jobs[:] = [job]
    collision_wake.set()
    return True


def _forward_collision_toggle(cmd, val):
    """토글의 STOP 판단은 Nano에 즉시 맡기고, 제한 때문에 막힌 시작만 확인 후 재개한다."""
    global collision_toggle, collision_toggle_seq
    with collision_lock:
        if not _cmd_current(): return False
        _cancel_collision_jobs()
        collision_toggle_seq = (collision_toggle_seq + 1) & 0xFFFFFFFF
        toggle = dict(cmd=cmd, val=val, token=collision_toggle_seq, session=_collision_session(),
                      epoch=stop_epoch, generation=collision_job_generation, seen=False)
        collision_toggle = toggle
    def current():
        with collision_lock:
            return (link_ready and collision_toggle is toggle and toggle['epoch'] == stop_epoch
                    and toggle['session'] == _collision_session()
                    and toggle['generation'] == collision_job_generation)
    packet = bytes([RF_HEADER, 0xC2]) + toggle['token'].to_bytes(4, 'little') + bytes([cmd, val])
    return _serial_send(packet, current)


def _apply_collision_motion_report(packet):
    global collision_lower_goal
    if len(packet) != 8: return False
    token = int.from_bytes(packet[1:5], 'little')
    with collision_lock:
        toggle = collision_toggle
        if (not link_ready or toggle is None or toggle['seen'] or token != toggle['token']
                or toggle['session'] != _collision_session() or toggle['epoch'] != stop_epoch
                or toggle['generation'] != collision_job_generation): return False
        state = packet[5]
        if state not in (1, 2, 3, 4): return False
        toggle['seen'] = True
        if state == 1:  # Nano가 실제로 토글을 '시작'으로 해석했다는 응답이다.
            direction = DIR_DOWN if toggle['val'] == DIR_TOGGLE_DOWN else DIR_UP
            collision_lower_goal = 100.0 if direction == DIR_DOWN else 0.0
            collision_jobs[:] = [dict(cmd=toggle['cmd'], val=direction, session=toggle['session'],
                                     epoch=toggle['epoch'], generation=toggle['generation'])]
        else:
            collision_lower_goal = float(packet[6])
    collision_wake.set()
    return True


def _forward_collision_up(cmd):
    global collision_lower_goal
    with collision_lock:
        if not _cmd_current(): return False
        _cancel_collision_jobs()
        collision_lower_goal = 0.0
        generation, session, epoch = collision_job_generation, _collision_session(), stop_epoch
    def current():
        with collision_lock:
            return (link_ready and session == _collision_session() and epoch == stop_epoch
                    and generation == collision_job_generation)
    return _serial_send(bytes([RF_HEADER, cmd, DIR_UP]), current)


def _forward_collision_position(cmd, val):
    """이미 적용된 모든 상한 안의 목표는 추가 거래 없이 즉시 전달한다."""
    global collision_lower_goal
    with collision_lock:
        if not _cmd_current(): return False
        limit = collision_applied
        if collision_pending is not None:
            limit = collision_pending['cap'] if limit is None else min(limit, collision_pending['cap'])
        if val != 0 and (collision_applied is None or limit is None or val > limit): return None
        _cancel_collision_jobs()
        collision_lower_goal = float(val)
        generation, session, epoch = collision_job_generation, _collision_session(), stop_epoch
    def current():
        with collision_lock:
            return (link_ready and session == _collision_session() and epoch == stop_epoch
                    and generation == collision_job_generation)
    return _serial_send(bytes([RF_HEADER, cmd, val]), current)


def _service_collision_limit():
    global collision_applied, collision_granted, collision_pending
    global collision_sent, collision_ack, collision_sent_at, collision_lower_goal, collision_context
    global collision_lower_down_report
    request = _collision_request()
    if request is None: return False
    session, data, desired = request['session'], request['data'], request['wire']
    now = time.monotonic()
    with collision_lock:
        if (not link_ready or session != _collision_session()
                or request['generation'] != collision_job_generation): return False
        if collision_context != session:
            collision_context = session
            collision_applied = collision_granted = collision_pending = None
            collision_sent = collision_ack = None
            collision_lower_goal = None
        pending = collision_pending
        if pending is not None and pending['session'] != session:
            collision_applied = collision_granted = collision_pending = None
            collision_sent = collision_ack = None
            pending = None
        if (pending is not None and pending['session'] == session and pending['sent']
                and collision_ack == pending['cap'] and newer(request['report'], pending['report'])
                and data.get('collision_limit') == pending['cap']):
            # 적용 확인과 실제 원단 복귀를 구분한다. 복귀 명령이 뒤에서 기다리는 교착을 막는다.
            collision_applied = pending['cap']
            if request['joint_descent']:
                collision_granted = None
            collision_pending = pending = None
        if collision_applied is not None and data.get('collision_limit') == collision_applied:
            if data['pos'] <= collision_applied + 1e-9:
                collision_granted = collision_applied
            elif not data.get('moving') and collision_granted is None:
                # 원단이 상한 목표에 도착한 뒤 관성으로 상한을 조금 넘어 멈춘 경우.
                # Nano가 이 상한을 적용 중이라 더 펼쳐지지 않으므로 실제 위치를 허가값으로 쓴다.
                # (상한 아래로 다시 감기길 기다리면 아무도 감지 않아 프레임이 영원히 멈춘다.)
                collision_granted = float(data['pos'])
        if collision_granted is not None and data['pos'] > collision_granted + 1e-9:
            collision_granted = None
        if pending is None and (collision_applied is None or collision_applied != desired
                                or data.get('collision_limit') != collision_applied):
            pending = dict(cap=desired, session=session, sent=False,
                           report=request['report'], last_send=0.0)
            collision_pending = pending
            collision_sent = desired; collision_ack = None
        elif pending is not None and not pending['sent'] and pending['cap'] != desired:
            pending['cap'] = desired
            collision_sent = desired; collision_ack = None
        send_cap = pending is not None and (not pending['sent'] or now - pending['last_send'] >= 1.0)
        job = collision_jobs[0] if pending is None and collision_applied == desired and collision_jobs else None
    if send_cap:
        # 원단 상한 완화는 프레임 범위를 줄인다. 먼저 프레임 출력을 차단한다.
        with motor_lock:
            with collision_lock:
                if collision_pending is not pending: return False
                relaxing = collision_granted is not None and pending['cap'] > collision_granted
            frame = request['frame']
            descending = ((frame.mode == 1 and frame.tgt > frame.hal.precise_pos)
                          or (frame.mode == 2 and frame.dir == DIR_DOWN))
            maximum = (REFERENCE_LENGTH_MM - FRAME_REFERENCE_OFFSET_MM - FRAME_BODY_THICKNESS_MM
                       - LOWER_END_BAR_THICKNESS_MM - BOTTOM_CLEARANCE_MM - LOWER_PHYSICAL_HOME_OFFSET_MM
                       - pending['cap'] / 100.0 * lower_axis_meta['length'])
            target_inside = (frame.mode == 1
                             and frame.hal.geometry.percent_to_position(frame.tgt) <= maximum + 1e-9)
            if relaxing and descending and not target_inside: frame.mot.stop()
        def cap_current():
            with collision_lock:
                if (not link_ready or _collision_session() != session or collision_pending is not pending
                        or pending['session'] != session):
                    return False
                current = get_safe_bottom_limit()
                if current is None or pending['cap'] > math.floor(current + 1e-9): return False
                if not pending['sent']: pending['report'] = link_last_report
                pending['sent'] = True
                return True
        sent = _serial_send(bytes([RF_HEADER, CMD_COLLISION_LIMIT, pending['cap']]), cap_current)
        if sent:
            with collision_lock:
                if collision_pending is pending:
                    pending['last_send'] = time.monotonic()
                    collision_sent_at = pending['last_send']
        return sent
    if job is not None:
        capped = job['cmd'] in (CMD_LOWER_B, CMD_ALL)
        value = min(job['val'], collision_applied) if capped else job['val']
        # 상한에 잘린 전개 명령은 원래 목표를 버리지 않는다. 프레임이 올라가며 상한이
        # 커지면 남은 만큼 이어서 보내 원단이 프레임을 따라 내려가게 한다.
        partial = capped and value < job['val'] and _frame_rising(request['frame'])
        if job.get('sent') is not None and value <= job['sent']:
            if partial: return True
            with collision_lock:
                if collision_jobs and collision_jobs[0] is job:
                    collision_jobs.pop(0)
                    if job['generation'] == collision_job_generation:
                        collision_lower_goal = float(job['sent'])
            return True
        def job_current():
            with collision_lock:
                return (link_ready and _collision_session() == job['session']
                        and job['epoch'] == stop_epoch and job['generation'] == collision_job_generation
                        and bool(collision_jobs) and collision_jobs[0] is job)
        sent = _serial_send(bytes([RF_HEADER, job['cmd'] & 0xFF, value & 0xFF]), job_current)
        if sent:
            with collision_lock:
                if collision_jobs and collision_jobs[0] is job:
                    if partial:
                        job['sent'] = value
                    else:
                        collision_jobs.pop(0)
                        if job['generation'] == collision_job_generation:
                            collision_lower_goal = _collision_job_goal(dict(job, val=value), data)
                            if _is_manual_lower_down(job['cmd'], value):
                                collision_lower_down_report = link_last_report
            collision_wake.set()
        return sent
    return True


def collision_loop():
    while rf_running:
        collision_wake.wait(0.05)
        collision_wake.clear()
        if LOCAL_ONLY or not physical_collision_enabled(): continue
        try:
            _service_collision_limit()
        except Exception as exc:
            log(f'[COLLISION] 안전 제한 처리 실패: {exc}')
            invalidate_link()


def _frame_floor_allowed():
    if not physical_collision_enabled(): return True
    if LOCAL_ONLY:
        limit = get_local_frame_limit()
        frame = motor_nodes.get(CMD_LOWER_F)
        return limit is not None and frame.hal.precise_pos < limit
    cap = get_safe_bottom_limit(); meta = lower_axis_meta
    if cap is None or meta is None: return False
    if cap < meta['minimum'] / meta['length'] * 100.0 - 1e-9: return False
    _refresh_collision_limit()
    with state_lock: data = copy.deepcopy(lower_state)
    if not valid_state(data) or data['geom'] != link_geom: return None
    if time.monotonic() - link_last_rx > 5.0: return None
    frame = motor_nodes[CMD_LOWER_F]
    with collision_lock:
        granted, applied, pending = collision_granted, collision_applied, collision_pending
        if collision_context != _collision_session(): return None
        # 위치 제어와 수동 하강 모두 확인된 원단 상한에서 기하학적
        # 프레임 한계를 구한다. 상한 완화 중에는 더 보수적인 값을 쓴다.
        if granted is None: return None
        if pending is not None and pending['session'] != _collision_session(): return None
        joint_descent = (frame.mode == 2 and frame.dir == DIR_DOWN
                         and collision_descent_cap is not None)
        if joint_descent and (pending is not None or applied != collision_descent_cap):
            return None
        known_caps = (applied, pending['cap'] if pending is not None and pending['sent'] else applied)
        if data.get('collision_limit') not in known_caps: return None
        # 완화 중에는 더 작은 프레임 범위를 먼저 적용한다. 엄격한 제한은 확인 전까지 확대하지 않는다.
        effective = max(granted, pending['cap']) if pending is not None else granted
    if data['pos'] > effective + 1e-9: return None
    if joint_descent:
        effective += JOINT_DESCENT_CLEARANCE_PERCENT
    maximum = (REFERENCE_LENGTH_MM - FRAME_REFERENCE_OFFSET_MM - FRAME_BODY_THICKNESS_MM
               - LOWER_END_BAR_THICKNESS_MM - BOTTOM_CLEARANCE_MM - LOWER_PHYSICAL_HOME_OFFSET_MM
               - effective / 100.0 * meta['length'])
    max_count = int(math.floor((maximum - frame.hal.geometry.home) / frame.hal.geometry.units_per_pulse + 1e-9))
    if frame.hal.count < max_count: return True
    if joint_descent: return False
    request = _collision_request()
    if request is not None and request['joint_descent'] and request['wire'] != applied: return None
    if request is not None and request['wire'] < effective: return None
    if _frame_waits_for_blind(frame, data, effective): return None
    return False


def _frame_waits_for_blind(frame, data, effective):
    """원단이 더 감겨야 갈 수 있는 프레임 하강은 명령을 끝내지 않고 기다린다."""
    if frame.mode == 1 and frame.tgt > frame.hal.precise_pos:
        # 위치 목표: 원단이 목표에 필요한 길이보다 길면 원단이 올라가길 기다린다.
        target_cap = get_safe_bottom_limit(frame.tgt)
        return target_cap is not None and math.floor(target_cap + 1e-9) < effective
    if frame.mode == 2 and frame.dir == DIR_DOWN:
        # 수동 하강: 원단이 감기는 중이면 따라 내려간다. 멈춰 있으면 기존처럼 한계에서 정지.
        with collision_lock:
            goal = (_collision_job_goal(collision_jobs[0], data) if collision_jobs
                    else collision_lower_goal)
        retracting = goal is not None and goal < float(data['pos']) - 1e-9
        return retracting or (bool(data.get('moving')) and data.get('direction') == DIR_UP)
    return False


def _frame_rising(frame):
    return ((frame.mode == 1 and frame.tgt < frame.hal.precise_pos)
            or (frame.mode == 2 and frame.dir == DIR_UP))


def get_safe_position_targets(upper, frame, blind):
    if physical_collision_enabled():
        if LOCAL_ONLY:
            limit = get_local_frame_limit()
            if limit is None: return None
            frame = min(frame, limit)
        else:
            cap = get_safe_bottom_limit(frame)
            if cap is None: return None
            meta = lower_axis_meta
            if cap < meta['minimum'] / meta['length'] * 100.0: return None
            blind = min(blind, max(0, math.floor(cap + 1e-9)))
    if MIN_BLIND_GAP_MM is not None:
        up = motor_nodes.get(CMD_UPPER); body = motor_nodes.get(CMD_LOWER_F)
        if up is None or body is None: return None
        limit = body.hal.geometry.percent_to_position(frame) - MIN_BLIND_GAP_MM
        upper = min(upper, limit / up.hal.geometry.length * 100.0)
    return upper, frame, blind


def restore_local_positions():
    """기존 % 복원을 유지하고, 유효한 추가 카운트가 있으면 원본을 보존한다."""
    with state_lock:
        for cmd_id, node in motor_nodes.items():
            if cmd_id in restored_position_ids:
                node.hal.pos = current_positions[cmd_id]
                record = local_counts.get(str(cmd_id))
                if record is not None:
                    count = record.get('count') if isinstance(record, dict) else None
                    geometry = node.hal.geometry
                    tolerance = geometry.units_per_pulse / geometry.length * 100.0 + 1e-5
                    if (type(count) is int and -(1 << 31) <= count < (1 << 31)
                            and record.get('geom') == geom_id(geometry)
                            and abs(geometry.count_to_percent(count) - current_positions[cmd_id]) <= tolerance):
                        node.hal.count = count
                    else:
                        # 추가 필드가 없거나 잘못되어도 기존 %/기준 위치는 그대로 쓴다.
                        log(f'[STATE] CMD=0x{cmd_id:02x} 원본 카운트 불일치: 기존 % 위치로 복원')
            node.reference_valid = cmd_id in restored_position_ids or '--initialize-home' in sys.argv
            current_positions[cmd_id] = node.hal.pos
            # 부팅 시 자동 이동을 시작하지 않는다. 새로운 명령이 들어와야 구동한다.
            node.tgt = node.hal.precise_pos
            target_positions[cmd_id] = node.tgt
            log(f"CMD=0x{cmd_id:02x} 위치 초기화: {node.hal.pos}% (cnt={node.hal.count})")
            log(f"  거리 모드={node.hal.geometry.mode}, 단위={node.hal.geometry.units}")


class HallSensorLinux:
    """기존 명령 방향으로 A 상승 펄스를 센다. 정지 후 추가 펄스도 보존한다."""
    def __init__(self, pin_a, pin_b, total_pulses=UPPER_TOTAL_PULSES, geometry=None):
        self.geometry = geometry if geometry is not None else AxisGeometry(total_pulses)
        self.total_pulses = self.geometry.total_pulses
        self.count = 0; self.dir = 1
        self._pa = Button(pin_a, pull_up=True)
        self._pb = Button(pin_b, pull_up=True)
        self._pa.when_released = self._isr

    def _isr(self):
        # B상은 사용하지 않는다. stop() 후에도 A 펄스 감시는 계속된다.
        # 카운트를 경계에서 자르지 않고, 기존 출력 직전 범위/충돌 검사를 유지한다.
        self.count += self.dir

    @property
    def position_units(self):
        return self.geometry.count_to_position(self.count)

    @property
    def precise_pos(self):
        return self.geometry.count_to_percent(self.count)

    @property
    def pos(self):
        # CLI/기존 내부 상태는 정수 창 기준 %다. BLE 변환은 precise_pos를 쓴다.
        return max(0, min(100, int(self.precise_pos + 1e-9)))

    @pos.setter
    def pos(self, pct):
        # 저장된 %를 복원할 때도 홈 오프셋과 유효 범위를 포함한 역식을 사용한다.
        # 이 대입은 센서로 원점을 찾는 절차가 아니므로 전원 차단 중 이동은 검출 못 한다.
        self.count = self.geometry.percent_to_count(pct)

class PositionController:
    """목표 방향으로 항상 같은 속도(POSITION_FAST_SPEED)로 구동한다. 목표 근처 저속
    구간은 없다. 펄스 분해능 도착 판정(지나침 포함)은 MotorNode 담당."""
    FAST_SPEED = POSITION_FAST_SPEED

    def reset(self): pass

    def compute(self, curr, tgt):
        err = float(tgt) - float(curr)
        if err == 0: return 0.0, True
        spd = self.FAST_SPEED
        return (spd if err > 0 else -spd), False

class MotorNode:
    def __init__(self, motor_id, mot, hal, controller):
        self.motor_id = motor_id; self.mot = mot
        self.hal = hal; self.controller = controller
        self.mode = 0  # 0=IDLE, 1=POS, 2=DIR
        self.tgt = 0; self.dir = DIR_STOP
        self.rev = 0; self._track_target = None; self._prev_count = None
        self.arrived_target = None
        self.reference_valid = True
        self.group_up = None
        # mode 3(보정 이동)용 데드맨/스톨 추적
        self.calib_deadline = 0.0
        self.calib_count = None
        self.calib_change_t = 0.0

    def _movement_allowed(self, sign):
        """위치/수동 명령 모두 출력 직전에 같은 축 범위 및 선택적 간격 검사를 거친다."""
        if not self.hal.geometry.direction_allowed(self.hal.count, sign):
            return False
        closing = ((self.motor_id == CMD_UPPER and sign > 0)
                   or (self.motor_id == CMD_LOWER_F and sign < 0))
        if closing and MIN_BLIND_GAP_MM is not None:
            gap = get_blind_gap()
            # 두 축의 좌표가 준비되지 않았으면 간격을 좁히는 구동을 허용하지 않는다.
            if gap is None: return False
            if gap <= MIN_BLIND_GAP_MM:
                other_id = CMD_LOWER_F if self.motor_id == CMD_UPPER else CMD_UPPER
                other = motor_nodes.get(other_id)
                if other is not None and other.mode == 1:
                    opening = other.tgt > other.hal.precise_pos if other_id == CMD_LOWER_F else other.tgt < other.hal.precise_pos
                    if opening: return None
                if (self.motor_id == CMD_LOWER_F and self.mode == 2 and self.dir == DIR_UP
                        and self.group_up is not None and other is not None
                        and other.group_up is self.group_up and other.mode == 2 and other.dir == DIR_UP):
                    # 같은 전체 올림 명령일 때만 프레임 출력을 잠시 끄고 재개를 기다린다.
                    return None
                return False
        if self.motor_id == CMD_LOWER_F and sign > 0:
            return _frame_floor_allowed()
        return True

    def _stop_at_limit(self):
        self.mot.stop()
        with motor_lock:
            self.mode = 0; self.dir = DIR_STOP; self.tgt = self.hal.pos; self.group_up = None
        with state_lock:
            current_positions[self.motor_id] = self.hal.pos
            target_positions[self.motor_id] = self.hal.pos
            manual_directions[self.motor_id] = DIR_STOP
        log(f"[LIMIT] {CMD_NAMES.get(self.motor_id, '?')} 범위/간격 제한 -> 정지")

    def _stop_calibration_jog(self, reason=None):
        self.mot.stop()
        with motor_lock:
            self.mode = 0; self.dir = DIR_STOP; self.tgt = self.hal.pos
        with state_lock:
            current_positions[self.motor_id] = self.hal.pos
            target_positions[self.motor_id] = self.hal.pos
            manual_directions[self.motor_id] = DIR_STOP
        if reason:
            log(f"[CALIB] {CMD_NAMES.get(self.motor_id, '?')} 보정 이동 정지: {reason}")

    def update(self):
        with motor_lock:
            self._update_locked()

    def _update_locked(self):
        if _config_updating or not motion_config.ready or local_fault or not self.reference_valid or (not link_ready and not LOCAL_ONLY):
            self.mot.stop(); return
        rev = self.rev
        mode, target, direction = self.mode, self.tgt, self.dir

        if mode == 1:
            target = self.hal.geometry.clamp_percent(target)
            with motor_lock:
                self.tgt = target
            with state_lock:
                target_positions[self.motor_id] = target
            count = self.hal.count
            prev = self._prev_count if self._track_target == target else None
            self._track_target, self._prev_count = target, count
            output, _ = self.controller.compute(self.hal.geometry.count_to_percent(count), target)
            if rev != self.rev: return
            tgt_count = self.hal.geometry.percent_to_count(target)
            crossed = prev is not None and (prev - tgt_count) * (count - tgt_count) <= 0
            reached = self.hal.geometry.target_reached(count, target) or crossed
            if reached:
                self.mot.stop()
                self.mode = 0; self.dir = DIR_STOP
                self.arrived_target = target
                with state_lock: manual_directions[self.motor_id] = DIR_STOP
                return

            allowed = self._movement_allowed(1 if output > 0 else -1)
            if rev != self.rev: return
            if allowed is None:
                self.mot.stop(); return
            if not allowed:
                self._stop_at_limit()
                return

            if output > 0:
                self.hal.dir = 1
                with motor_lock: self.dir = DIR_DOWN
                with state_lock: manual_directions[self.motor_id] = DIR_DOWN
                self.mot.forward(output)
            else:
                self.hal.dir = -1
                with motor_lock: self.dir = DIR_UP
                with state_lock: manual_directions[self.motor_id] = DIR_UP
                self.mot.backward(abs(output))

        elif mode == 2:
            self.arrived_target = None
            sign = 1 if direction == DIR_DOWN else -1 if direction == DIR_UP else 0
            allowed = not sign or self._movement_allowed(sign)
            if rev != self.rev: return
            if allowed is None:
                self.mot.stop(); return
            if not allowed:
                self._stop_at_limit()
                return
            if direction == DIR_UP:
                self.hal.dir = -1; self.mot.backward(MANUAL_MOTOR_SPEED)
            elif direction == DIR_DOWN:
                self.hal.dir = 1; self.mot.forward(MANUAL_MOTOR_SPEED)
            else:
                self.mot.stop()
        elif mode == 3:
            # 위치 오차 보정용 수동 이동. UP은 0% 경계/간격 검사를 하지 않는다(오차 때문에
            # 실제로는 덜 올라간 상태에서 더 올려야 하므로). DOWN은 평소 제한을 쓰되,
            # 상단 블라인드의 상단-프레임 안전거리 검사는 하지 않는다(사용자가 보면서 조정).
            self.arrived_target = None
            now = time.monotonic()
            sign = 1 if direction == DIR_DOWN else -1 if direction == DIR_UP else 0
            if not sign or now > self.calib_deadline:
                self._stop_calibration_jog('데드맨 시간 초과' if sign else None)
                return
            count = self.hal.count
            if count != self.calib_count:
                self.calib_count = count; self.calib_change_t = now
            elif now - self.calib_change_t >= CALIBRATION_STALL_SECONDS:
                self._stop_calibration_jog('펄스 변화 없음(끝에 닿음)')
                return
            if sign > 0:
                if self.motor_id == CMD_UPPER:
                    # 축 범위만 검사하고 프레임과의 간격(safety_gap_mm)은 무시한다.
                    allowed = self.hal.geometry.direction_allowed(self.hal.count, 1)
                else:
                    # 프레임 DOWN은 바닥 여유 검사를 유지한다(하단 본체가 바닥에 닿지 않게).
                    allowed = self._movement_allowed(1)
                if rev != self.rev: return
                if allowed is None:
                    self.mot.stop(); return
                if not allowed:
                    self._stop_calibration_jog('범위/간격 제한')
                    return
                self.hal.dir = 1; self.mot.forward(CALIBRATION_MOTOR_SPEED)
            else:
                self.hal.dir = -1; self.mot.backward(CALIBRATION_MOTOR_SPEED)
        else:
            self.mot.stop()

def stop_local(disable=False):
    with motor_lock:
        for node in list(motor_nodes.values()):
            node.rev += 1; node.mode = 0; node.dir = DIR_STOP; node.group_up = None
            node.arrived_target = None
            try: node.mot.stop()
            except Exception: pass
            node.tgt = node.hal.pos
            with state_lock:
                current_positions[node.motor_id] = node.tgt
                target_positions[node.motor_id] = node.tgt
                manual_directions[node.motor_id] = DIR_STOP
        if disable and stby_pin is not None:
            try: stby_pin.off()
            except Exception: pass


def motor_loop():
    global local_fault
    try:
        _motor_loop()
    except Exception as e:
        try: log(f"모터 제어 루프 고장: {e}")
        except Exception: pass
    finally:
        local_fault = True
        stop_local(disable=True)
        xbee_fwd(CMD_STOP, 0)


def _motor_loop():
    global _status_line, _last_notified_positions
    debug_t = 0; save_t = 0; config_t = 0
    with state_lock: prev_pos = _position_save_snapshot()

    while rf_running:
        if time.monotonic() - config_t >= 1.0:
            config_t = time.monotonic()
            reload_motion_config()
        _refresh_collision_limit()
        _service_calibration_lower()
        for node in list(motor_nodes.values()): node.update()

        with state_lock:
            for cmd_id, node in motor_nodes.items():
                current_positions[cmd_id] = node.hal.pos
            now = time.time()
            curr_snap = dict(current_positions)
            tgt_snap = dict(target_positions)
            raw_snap = _position_save_snapshot()
            count_snap = {mid: node.hal.count for mid, node in motor_nodes.items()}

        if now - save_t >= POSITION_SAVE_SECONDS:
            if raw_snap != prev_pos:
                if save_state(): prev_pos = raw_snap
            save_t = now

        if now - debug_t >= POSITION_REPORT_SECONDS:
            debug_t = now
            u, f, b = curr_snap.get(CMD_UPPER, 0), curr_snap.get(CMD_LOWER_F, 0), curr_snap.get(CMD_LOWER_B, 0)
            u_rel = round(min(100, u / f * 100)) if f > 0 else 0
            new_status = (
                f" 현재: 상단={u}%(상대 {u_rel}%) 프레임={f}% 하단={b}% | "
                f"목표: 상단={tgt_snap.get(CMD_UPPER, 0)}% "
                f"프레임={tgt_snap.get(CMD_LOWER_F, 0)}% "
                f"하단={tgt_snap.get(CMD_LOWER_B, 0)}%"
            )
            gap = get_blind_gap()
            if gap is not None:
                unit = motor_nodes[CMD_UPPER].hal.geometry.units
                new_status += f" | 간격 d={gap:.2f}{unit}"
            new_status += f" | cnt 상단={count_snap.get(CMD_UPPER, '?')} 프레임={count_snap.get(CMD_LOWER_F, '?')}"

            with _status_lock:
                _clear_status_line()
                _status_line = new_status
                _redraw_status_line()

            upper_frame_blind = tuple(encode_position_payload())
            if upper_frame_blind != _last_notified_positions:
                _last_notified_positions = upper_frame_blind
                notify_position_updated()

        time.sleep(MOTOR_LOOP_SECONDS)

# ==========================================
# 7. XBee 통신
# ==========================================
def _xbee_read_at_window(ser, seconds, response_state=None):
    """Drain a bounded window, finding OK\r even across reads and RF data.

    Receiving RF data does not break the host's transmit guard time. Keep only
    the suffix needed for matching so periodic Nano reports cannot grow memory.
    """
    end = time.monotonic() + seconds
    tail = response_state.get('tail', b'') if response_state is not None else b''
    acknowledged = response_state.get('ok', False) if response_state is not None else False
    received = 0
    while time.monotonic() < end:
        chunk = ser.read(min(ser.in_waiting or 1, 1024))
        if chunk:
            received += len(chunk)
            combined = tail + chunk
            acknowledged = acknowledged or b'OK\r' in combined
            tail = combined[-2:]
    if response_state is not None:
        response_state.update(tail=tail, ok=acknowledged)
    return acknowledged, received


def _xbee_write_at(ser, command):
    if ser.write(command) != len(command):
        raise OSError('incomplete XBee AT write')
    ser.flush()


def _xbee_exit_at(ser):
    # A missing OK does not prove command mode was not entered. Explicitly
    # leave it before returning to binary application traffic. Outside command
    # mode these ASCII bytes are ignored by the Nano's framed protocol.
    _xbee_write_at(ser, b'ATCN\r')
    acknowledged, _ = _xbee_read_at_window(ser, 2.0)
    log('[XBEE_AT_EXIT] ATCN 응답=' + ('OK' if acknowledged else '미확인'))


def _xbee_enter_at_break(ser):
    """S2C alternative command-mode entry over the existing UART TX line.

    Read during BREAK as well as after release: the OK may arrive before the
    line is released. Always release TX even on disconnect or interruption.
    """
    log('[XBEE_BREAK_START] Holding UART BREAK for 6.5 seconds')
    response = {}
    try:
        ser.break_condition = True
        _xbee_read_at_window(ser, XBEE_BREAK_SECONDS, response)
    finally:
        ser.break_condition = False
    entered, _ = _xbee_read_at_window(ser, XBEE_BREAK_RESPONSE_SECONDS, response)
    if entered:
        log('[XBEE_BREAK_OK] Command mode OK received')
    else:
        log('[XBEE_BREAK_FAILED] No command mode OK received')
    return entered


def _xbee_software_reset(ser):
    log('[XBEE_AT_START] 송신 보호시간 4초, AT 응답 확인 5초')
    _xbee_read_at_window(ser, XBEE_AT_GUARD_SECONDS)
    _xbee_write_at(ser, b'+++')
    entered, _ = _xbee_read_at_window(ser, XBEE_AT_RESPONSE_SECONDS)
    if not entered:
        log('[XBEE_AT_MODE_FAILED] No OK for +++; trying UART BREAK')
        entered = _xbee_enter_at_break(ser)
        if not entered:
            _xbee_exit_at(ser)
            return False
    log('[XBEE_AT_MODE_OK] AT 명령 모드 응답 확인')
    _xbee_write_at(ser, b'ATFR\r')
    reset_ok, received = _xbee_read_at_window(ser, XBEE_RESET_WAIT_SECONDS)
    if not reset_ok:
        log(f'[XBEE_RESET_UNCONFIRMED] ATFR 응답 없음; 수신={received}바이트')
        _xbee_exit_at(ser)
        return False
    log(f'[XBEE_RESET_OK] ATFR 응답 확인; 응답/재기동 대기 중 수신={received}바이트')
    return True


def xbee_init():
    global xb_ser, _xb_rx_bytes, _xb_sync_rx, _xb_sync_bad, _xb_legacy_rx, _xb_init_t
    if not xbee_lock.acquire(timeout=0.05): return False
    ser = None
    try:
        if xb_ser is not None:
            try: xb_ser.close()
            except Exception: pass
        xb_ser = None
        invalidate_link()
        ser = serial.Serial(XBEE_PORT, XBEE_BAUD, timeout=0.1, write_timeout=XBEE_WRITE_TIMEOUT)
        ser.reset_input_buffer(); ser.reset_output_buffer()
        if os.environ.get('IOTSBC_XBEE_AT_RESET') == '1':
            if not _xbee_software_reset(ser):
                log('[XBEE_UART_FALLBACK] 리셋 미확인; UART 유지 후 일반 동기화 시도')
            ser.reset_input_buffer(); ser.reset_output_buffer()
        xb_ser = ser
        with _xb_diag_lock:
            _xb_rx_bytes = _xb_sync_rx = _xb_sync_bad = _xb_legacy_rx = 0
            _xb_init_t = time.monotonic()
            _link_diag_times.clear()
        log(f"XBee UART 초기화: {XBEE_PORT} @ {XBEE_BAUD}bps")
        return True
    except Exception as e:
        if ser is not None:
            try: ser.close()
            except Exception: pass
        xb_ser = None
        log(f"XBee 초기화 실패: {e}")
        return False
    finally:
        xbee_lock.release()


def invalidate_link():
    global link_ready, link_boot, link_generation, link_last_report, link_apply, link_geom
    global lower_axis_meta, collision_sent, collision_ack
    global collision_applied, collision_granted, collision_pending, collision_lower_goal, collision_job_generation
    global collision_context, collision_toggle
    global collision_lower_down_report, collision_descent_cap
    with link_lock:
        link_ready = False; link_boot = None; link_last_report = None
        link_apply = None; link_geom = None
        lower_axis_meta = None; collision_sent = None; collision_ack = None
        link_generation = (link_generation + 1) & 0xFFFFFFFF
        with collision_lock:
            collision_applied = collision_granted = collision_pending = collision_lower_goal = None
            collision_lower_down_report = collision_descent_cap = None
            collision_context = collision_toggle = None
            collision_jobs.clear(); collision_job_generation += 1
    stop_local()


def _close_xbee(expected=None):
    global xb_ser
    if not xbee_lock.acquire(timeout=0.05): return False
    try:
        if expected is not None and xb_ser is not expected: return False
        ser, xb_ser = xb_ser, None
        if ser is not None:
            try: ser.close()
            except Exception: pass
        invalidate_link()
        return True
    finally:
        xbee_lock.release()


def _serial_send(packet, condition=None):
    if not xbee_lock.acquire(timeout=0.05): return False
    failed = False
    try:
        ser = xb_ser
        if not _cmd_current(): return False
        if ser is None or not ser.is_open: return False
        if condition is not None and not condition(): return False
        if ser.write(packet) != len(packet): raise OSError('incomplete UART write')
        return True
    except Exception:
        failed = True
        return False
    finally:
        xbee_lock.release()
        if failed: _close_xbee(ser)

def xbee_fwd(cmd_id, val):
    """
    XBee 송신 프레임:
        [0xF0][CMD_ID][VALUE]

    3바이트 고정 프레임으로 만들어 UART 스트림에서 명령 경계를 명확히 한다.
    하단 MCU도 동일한 프레임 형식으로 수신해야 한다.
    """
    global lower_motion_seq
    if LOCAL_ONLY or not _cmd_current(): return False
    safe = (cmd_id in (CMD_STOP, CMD_HEARTBEAT) or
            cmd_id in (CMD_DIR_UPPER, CMD_DIR_LOWER_F, CMD_DIR_LOWER_B, CMD_DIR_ALL, CMD_CALIB_JOG) and val == DIR_STOP)
    if _config_updating and not safe: return False
    if not safe and not motion_config.ready:
        log('[CONFIG] 하단 구동 차단: 설치값 미입력')
        return False
    if not safe and not link_ready:
        log("XBee 이동 차단: 하단 상태 동기화 필요")
        return False
    if not safe:
        # 아래에서 이동 프레임이 나가기 전에 올린다 -- 진행 중인 STOP 재전송이
        # 이 이동 뒤에 STOP을 보내지 않게 한다(_lower_stop_resend_wanted 참고).
        lower_motion_seq += 1
    if cmd_id in (CMD_LOWER_B, CMD_ALL): val = _wire_percent(val)
    if safe and cmd_id != CMD_HEARTBEAT:
        _cancel_collision_jobs()
    if (not safe and physical_collision_enabled() and cmd_id in (CMD_DIR_LOWER_B, CMD_DIR_ALL)
            and val in (DIR_TOGGLE_UP, DIR_TOGGLE_DOWN)):
        return _forward_collision_toggle(cmd_id, val)
    if (not safe and physical_collision_enabled() and cmd_id in (CMD_DIR_LOWER_B, CMD_DIR_ALL)
            and val == DIR_UP):
        return _forward_collision_up(cmd_id)
    if not safe and physical_collision_enabled() and cmd_id in (CMD_LOWER_B, CMD_ALL):
        sent = _forward_collision_position(cmd_id, val)
        if sent is not None: return sent
    if (not safe and physical_collision_enabled()
            and cmd_id in (CMD_LOWER_B, CMD_ALL, CMD_DIR_LOWER_B, CMD_DIR_ALL)):
        return _queue_collision_command(cmd_id, val)
    return _serial_send(bytes([RF_HEADER, cmd_id & 0xFF, val & 0xFF]))


def _lower_stop_resend_wanted(job, motion_seq):
    """이 STOP을 아직 다시 보내야 하는가: 더 새로운 STOP이나 하단 이동 명령이 없었고,
    Nano가 아직 정지를 보고하지 않았고, 하단 링크가 살아 있을 때만."""
    return (job == _lower_stop_resend_job and motion_seq == lower_motion_seq
            and lower_stop_sync_state == LOWER_STOP_SYNC_WAIT_ACK and link_ready)


def _lower_stop_resend_worker(job, motion_seq):
    frame = bytes([RF_HEADER, CMD_STOP, 0])
    still_wanted = lambda: _lower_stop_resend_wanted(job, motion_seq)
    deadline = time.monotonic() + LOWER_STOP_RESEND_LIMIT_SECONDS
    resent = 0
    while time.monotonic() < deadline:
        time.sleep(LOWER_STOP_RESEND_SECONDS)
        if not still_wanted():
            if resent:
                if job != _lower_stop_resend_job or motion_seq != lower_motion_seq: why = '새 명령'
                elif not link_ready: why = '하단 링크 끊김'
                else: why = '정지 확인'
                log(f"[LOWER_STOP] STOP 재전송 {resent}회 후 종료 ({why})")
            return
        # 조건은 UART 잠금 안에서 한 번 더 확인한다 -- 확인과 전송 사이에 이동 명령이
        # 끼어들면 그 뒤에 STOP이 나가지 않게 한다.
        if _serial_send(frame, condition=still_wanted):
            resent += 1
            if resent == 1: log("[LOWER_STOP] 하단 정지 보고가 없어 STOP 재전송")
    if still_wanted():
        log(f"[LOWER_STOP] {LOWER_STOP_RESEND_LIMIT_SECONDS:.0f}초 동안 하단 정지 보고 없음 "
            f"(STOP 재전송 {resent}회): XBee 통신·Nano 상태 확인")


def start_lower_stop_resend():
    """방금 보낸 STOP의 재전송을 시작한다. 이전 STOP의 재전송은 이 호출로 끝난다."""
    global _lower_stop_resend_job
    _lower_stop_resend_job += 1
    threading.Thread(target=_lower_stop_resend_worker,
                     args=(_lower_stop_resend_job, lower_motion_seq),
                     name='lower-stop-resend', daemon=True).start()


def _log_sync_diag(key, message, interval=5.0):
    now = time.monotonic()
    with _xb_diag_lock:
        prev = _link_diag_times.get(key)
        if prev is not None and now - prev < interval:
            return
        _link_diag_times[key] = now
    log(message)


def send_sync(msg):
    return _serial_send(pack_sync(msg, down=True))


def request_lower_sync():
    global link_last_query
    with link_lock:
        # 설정 교체 중 이전 값이 새 generation으로 전송되면 Nano가 다음 갱신을 거절한다.
        if _config_updating: return False
        link_last_query = time.monotonic()
        sent = send_sync({'t': 'query', 's': link_session, 'q': link_generation,
                          'config': _motion_config_values(motion_config)})
        if not sent:
            _log_sync_diag('tx_fail', f"[LOWER_SYNC_WAIT] query 송신 실패 (XBEE_PORT={XBEE_PORT})")
        return sent


def _wire_percent(pos):
    return max(0, min(100, int(math.floor(float(pos) + 1e-5))))


def _adopt_lower(data):
    global lower_state, lower_legacy, lower_moving
    with state_lock:
        lower_state = copy.deepcopy(data); lower_legacy = False
        current_positions[CMD_LOWER_B] = _wire_percent(data['pos'])
        target_positions[CMD_LOWER_B] = _wire_percent(data['pos'])
        restored_position_ids.add(CMD_LOWER_B)
        manual_directions[CMD_LOWER_B] = data.get('direction', DIR_STOP)
    lower_moving = bool(data.get('moving', False))


def handle_lower_sync(msg):
    with link_lock:
        return _handle_lower_sync(msg)


def _handle_lower_sync(msg):
    global link_ready, link_boot, link_geom, link_apply, link_last_report, link_last_rx
    global lower_state, lower_save_t, lower_stop_checkpoint, lower_moving
    global lower_stop_sync_state, lower_direction_change_pending
    global lower_axis_meta
    if _config_updating: return False
    typ = msg.get('t')
    if typ == 'hello' and msg.get('s') == 0 and msg.get('q') == 0:
        if msg.get('b') == link_boot: return False
        if link_ready or link_boot is not None:
            invalidate_link()
            request_lower_sync()
        else:
            _log_sync_diag('hello_unpaired', "[LOWER_SYNC_WAIT] Nano 미초기화 hello(s=0,q=0) 수신 중: Pi→Nano query 수신 여부 확인")
            if time.monotonic() - link_last_query >= 0.5:
                request_lower_sync()
        return False
    if msg.get('s') != link_session or msg.get('q') != link_generation:
        _log_sync_diag('session_mismatch', f"[LOWER_SYNC_WAIT] 세션/세대 불일치 ({typ}: s={msg.get('s')}, q={msg.get('q')} != s={link_session}, q={link_generation})")
        return False
    if typ == 'hello':
        if link_ready: return False
        geom, boot = msg.get('g'), msg.get('b')
        if not isinstance(geom, str) or not isinstance(boot, int): return False
        axis = msg.get('axis')
        if not motion_config.ready or not isinstance(axis, dict) or axis.get('config') != motion_config.config_id:
            log('[CONFIG] 메인의 설치 설정이 Nano에 반영되지 않음: 설정 동기화 확인')
            return False
        lower_axis_meta = None
        if isinstance(axis, dict) and axis.get('units') in ('mm', '%'):
            nums = [axis.get(k) for k in ('length', 'minimum', 'maximum')]
            if (all(type(v) in (int, float) and math.isfinite(v) for v in nums)
                    and 0 <= nums[1] < nums[2] <= nums[0]):
                lower_axis_meta = dict(axis)
        link_ready = False; link_boot = boot; link_geom = geom
        with state_lock:
            chosen = copy.deepcopy(lower_state) if valid_state(lower_state) and lower_state['geom'] == geom else None
            if chosen is None and lower_state is None and lower_legacy and CMD_LOWER_B in restored_position_ids:
                chosen = dict(count=None, pos=current_positions[CMD_LOWER_B],
                              geom=geom, seq=0)
        if chosen is None and valid_state(msg.get('d')) and msg['d']['geom'] == geom:
            chosen = copy.deepcopy(msg['d'])
        if chosen is None and '--initialize-home' in sys.argv:
            home, maximum = msg.get('home'), msg.get('max')
            if (isinstance(home, (int, float)) and not isinstance(home, bool)
                    and isinstance(maximum, (int, float)) and not isinstance(maximum, bool)
                    and math.isfinite(home) and math.isfinite(maximum) and 0 <= home <= maximum <= 100):
                chosen = dict(count=0, pos=home, geom=geom, seq=0)
        if chosen is None:
            log("하단 기준 위치 없음/보정 불일치: 이동 차단")
            return False
        # C1의 기존 필드를 유지하며 구버전 Nano에도 저장된 사용자 제한을 해제한다.
        chosen['limit'] = 100.0
        link_apply = dict(t='apply', s=link_session, q=link_generation, b=boot, d=chosen)
        if lower_rehome_pending:
            # 원점 재설정: Nano가 이미 기준을 갖고 있어도 이 카운트로 덮어쓰게 한다.
            link_apply['rehome'] = True
        return send_sync(link_apply)
    if msg.get('b') != link_boot:
        _log_sync_diag('boot_mismatch', f"[LOWER_SYNC_WAIT] 부트 ID 불일치 ({typ}: b={msg.get('b')} != {link_boot})")
        return False
    # Nano가 기준값 적용/파일 저장을 거절한 원문을 남긴다. 실패 응답은 d=None일
    # 수도 있으므로 상태 검증 전에 출력해야 실제 원인이 통합 차단 문구에 가려지지 않는다.
    if typ == 'ack' and msg.get('ok') is False:
        log(f"[LOWER_SYNC_REJECTED] 하단 동기화 거부: {msg.get('error', '사유 없음')}")
        return False
    data = msg.get('d')
    if not valid_state(data) or data['geom'] != link_geom:
        _log_sync_diag('state_invalid', f"[LOWER_SYNC_WAIT] 하단 상태/좌표계 불일치 ({typ}: geom={data.get('geom') if isinstance(data, dict) else None} != {link_geom})")
        return False
    if data.get('fault'):
        log('[LOWER_FAULT] ' + data['fault'])
        invalidate_link()
        return False
    seq = msg.get('r')
    if isinstance(seq, bool) or not isinstance(seq, int) or not 0 <= seq <= 0xFFFFFFFF: return False
    if typ == 'ack':
        if msg.get('ok') is not True or link_apply is None:
            _log_sync_diag('ack_unexpected', f"[LOWER_SYNC_WAIT] ack 처리 보류 (ok={msg.get('ok')}, apply={'있음' if link_apply is not None else '없음'})")
            return False
        if link_apply.get('rehome'):
            _finish_lower_rehome(data)
        _adopt_lower(data)
        if not save_state():
            log("[LOWER_SYNC_ERROR] state.json 저장 실패로 하단 동기화 완료 보류")
            return False
        link_ready = True; link_apply = None; link_last_report = seq
        link_last_rx = time.monotonic(); lower_save_t = link_last_rx
        log("[LOWER_SYNC_READY] 하단 상태 동기화 및 저장 완료")
        collision_wake.set()
        return True
    if typ != 'state' or not link_ready: return False
    if not newer(seq, link_last_report): return False
    link_last_report = seq; link_last_rx = time.monotonic()
    old_moving = lower_moving
    with state_lock:
        lower_state = copy.deepcopy(data)
        current_positions[CMD_LOWER_B] = _wire_percent(data['pos'])
        manual_directions[CMD_LOWER_B] = data.get('direction', DIR_STOP)
        lower_moving = bool(data.get('moving', False))
        if not lower_moving:
            target_positions[CMD_LOWER_B] = _wire_percent(data['pos'])
            if data.get('direction', DIR_STOP) == DIR_STOP:
                lower_stop_sync_state = LOWER_STOP_SYNC_IDLE
                lower_direction_change_pending = None
    if lower_stop_checkpoint or (old_moving and not lower_moving) or link_last_rx - lower_save_t >= POSITION_SAVE_SECONDS:
        if save_state(): lower_save_t = link_last_rx; lower_stop_checkpoint = False
    collision_wake.set()
    return True


def heartbeat_loop():
    while rf_running:
        now = time.monotonic()
        with link_lock:
            if xb_ser is not None:
                if link_ready:
                    if now - link_last_rx > 5.0:
                        invalidate_link(); request_lower_sync()
                    else: xbee_fwd(CMD_HEARTBEAT, 0)
                elif now - link_last_query >= 1.0:
                    request_lower_sync()
                    with _xb_diag_lock:
                        rx_b, sync_rx, sync_bad, legacy_rx, init_t = (
                            _xb_rx_bytes, _xb_sync_rx, _xb_sync_bad, _xb_legacy_rx, _xb_init_t
                        )
                    if init_t and now - init_t >= 5.0:
                        if rx_b == 0:
                            _log_sync_diag('no_rx', f"[LOWER_SYNC_WAIT] XBee 수신 데이터 없음 (포트={XBEE_PORT}): 배선·전원·XBee 페어링·Nano 실행 상태 또는 IOTSBC_XBEE_AT_RESET=1 확인")
                        elif sync_rx == 0 and legacy_rx > 0:
                            _log_sync_diag('legacy_only', f"[LOWER_SYNC_WAIT] 구형 프레임만 수신 중 (수신={rx_b}B, E0/E1/E2={legacy_rx}, E3불량={sync_bad}): Nano 실행 파일/버전 확인")
                        elif sync_rx == 0 and sync_bad > 0:
                            _log_sync_diag('bad_e3', f"[LOWER_SYNC_WAIT] 0xE3 프레임 CRC/파싱 실패 (수신={rx_b}B, 불량={sync_bad}): UART/XBee 통신 품질 또는 motion_safety.py 버전 확인")
        time.sleep(HEARTBEAT_SECONDS)

def _is_newer_xbee_sequence(sequence, previous):
    if previous is None:
        return True
    diff = (int(sequence) - int(previous)) & 0xFF
    return 0 < diff <= 0x7F

def _apply_xbee_position(sequence, pos):
    """Legacy E0 cannot establish state or override authenticated raw reports."""
    return False


def _apply_collision_limit_ack(cap):
    global collision_ack
    with collision_lock:
        pending = collision_pending
        if (not link_ready or type(cap) is not int or pending is None or not pending['sent']
                or pending['session'] != _collision_session() or cap != pending['cap']): return False
        collision_ack = cap
    collision_wake.set()
    return True


def xbee_recv_loop():
    """
    XBee 수신 프레임:
        [0xE0][SEQUENCE][POSITION]

    UART는 스트림이므로 고정 read에 의존하지 않고 버퍼를 이용해
    E0 위치 프레임을 재동기화한다.
    """
    global lower_stop_sync_state, lower_direction_change_pending
    global last_xbee_position_sequence, lower_stop_checkpoint
    global _xb_rx_bytes, _xb_sync_rx, _xb_sync_bad, _xb_legacy_rx
    rx_buffer = bytearray()
    last_retry_t = 0
    while rf_running:
        ser = xb_ser
        try:
            now = time.time()
            if ser is None or not ser.is_open:
                rx_buffer.clear()
                if now - last_retry_t >= 5.0:
                    last_retry_t = now
                    log("XBee 재연결 시도 중...")
                    xbee_init()
                time.sleep(0.1)
                continue

            waiting = ser.in_waiting
            if waiting > 0:
                chunk = ser.read(waiting)
                if chunk:
                    rx_buffer.extend(chunk)
                    with _xb_diag_lock:
                        _xb_rx_bytes += len(chunk)
            if ser is not xb_ser:
                rx_buffer.clear(); continue

            while rx_buffer:
                if rx_buffer[0] == COLLISION_ACK_HEADER:
                    if len(rx_buffer) < 2: break
                    _apply_collision_limit_ack(rx_buffer[1]); del rx_buffer[:2]
                    continue
                if rx_buffer[0] == 0xE3:
                    msg, consumed = unpack_sync(rx_buffer)
                    if not consumed: break
                    del rx_buffer[:consumed]
                    if msg is not None:
                        with _xb_diag_lock: _xb_sync_rx += 1
                        handle_lower_sync(msg)
                    else:
                        with _xb_diag_lock: _xb_sync_bad += 1
                    continue
                if rx_buffer[0] == MOTION_STATUS_HEADER:
                    # 토글을 Nano가 시작/정지 중 무엇으로 해석했는지 요청 토큰으로 확인한다.
                    if len(rx_buffer) < 8: break
                    with _xb_diag_lock: _xb_legacy_rx += 1
                    _apply_collision_motion_report(bytes(rx_buffer[:8]))
                    del rx_buffer[:8]
                    continue
                if rx_buffer[0] == 0xE0:
                    if len(rx_buffer) < 3: break
                    sequence = rx_buffer[1]
                    pos = rx_buffer[2]
                    del rx_buffer[:3]
                    with _xb_diag_lock: _xb_legacy_rx += 1
                    _apply_xbee_position(sequence, pos)
                    continue

                if rx_buffer[0] == DIR_STATUS_HEADER:
                    if len(rx_buffer) < 2: break
                    direction = rx_buffer[1]; del rx_buffer[:2]
                    if direction not in (DIR_STOP, DIR_UP, DIR_DOWN):
                        log(f"XBee 잘못된 방향 상태: 0x{direction:02x}")
                        continue
                    with _xb_diag_lock: _xb_legacy_rx += 1
                    if link_ready and direction == DIR_STOP: lower_stop_checkpoint = True
                    continue

                if rx_buffer[0] == RF_HEADER:
                    if len(rx_buffer) < 3: break
                    ack_cmd, ack_val = rx_buffer[1], rx_buffer[2]; del rx_buffer[:3]
                    log(f"XBee 상태 프레임: [0x{ack_cmd:02x}, 0x{ack_val:02x}]")
                    continue

                del rx_buffer[0]
        except Exception as e:
            rx_buffer.clear(); _close_xbee(ser)
            log(f"XBee 수신 오류: {e}")
        time.sleep(0.01)

# ==========================================
# 8. 명령 처리기
# ==========================================
def set_position_target(cmd_id, value):
    value = max(0.0, min(100.0, float(value)))
    node = motor_nodes.get(cmd_id)
    if node is not None:
        value = node.hal.geometry.clamp_percent(value)
    if LOCAL_ONLY and cmd_id == CMD_LOWER_F:
        limit = get_local_frame_limit()
        if limit is not None: value = min(value, limit)

    with state_lock: target_positions[cmd_id] = value
    return value

# 정지 상태에서 이 범위(앱 %) 안의 같은 목표가 다시 오면 위치 제어를 새로 시작하지 않는다.
# 재시작하면 관성으로 지나친 몇 펄스를 되돌리느라 모터가 제자리에서 움찔거린다.
IDLE_TARGET_TOLERANCE_APP_PERCENT = 0.5


def _within_idle_target_tolerance(cmd_id, target):
    node = motor_nodes.get(cmd_id)
    if node is None: return False
    bounds = app_position_bounds()
    tolerance = (IDLE_TARGET_TOLERANCE_APP_PERCENT if bounds is None
                 else IDLE_TARGET_TOLERANCE_APP_PERCENT * bounds[0] / REFERENCE_LENGTH_MM)
    with motor_lock:
        target = node.hal.geometry.clamp_percent(target)
        return node.mode == 0 and abs(node.hal.precise_pos - target) < tolerance


def start_position_motor(cmd_id, target):
    if _config_updating or not motion_config.ready or cmd_id not in motor_nodes or local_fault or (not link_ready and not LOCAL_ONLY): return False
    node = motor_nodes[cmd_id]
    if not node.reference_valid: return False
    with motor_lock:
        geometry = node.hal.geometry
        target = geometry.clamp_percent(target)
        if node.mode == 1 and abs(node.tgt - target) < 1e-9: return True
        if node.mode == 0:
            # 목표 통과 후 관성으로 더 이동해도 같은 목표를 다시 추적하지 않는다.
            if node.arrived_target == target or geometry.target_reached(node.hal.count, target):
                return True
        node.rev += 1
        node.tgt = target
        node.arrived_target = None
        node._track_target = None
        node.controller.reset()
        node.dir = DIR_STOP
        node.mode = 1
        node.group_up = None
    with state_lock:
        manual_directions[cmd_id] = DIR_STOP
    log(f"{CMD_NAMES.get(cmd_id, '?')} 목표 → {target}%")
    return True

def apply_positions_direct(upper_val, frame_val, blind_val):
    return _dispatch(_apply_positions_direct, upper_val, frame_val, blind_val)


def _apply_positions_direct(upper_val, frame_val, blind_val):
    global lower_stop_sync_state
    if calibration_active:
        log('[CALIB] 위치 오차 보정 중: 위치 이동(스케줄 등) 무시')
        return False
    if _config_updating or not motion_config.ready or not link_ready or local_fault or any(not n.reference_valid for n in motor_nodes.values()): return False
    safe = get_safe_position_targets(upper_val, frame_val, blind_val)
    if safe is None: return False
    upper_val, frame_val, blind_val = safe
    upper = set_position_target(CMD_UPPER, upper_val)
    frame = set_position_target(CMD_LOWER_F, frame_val)
    blind = set_position_target(CMD_LOWER_B, blind_val)
    start_position_motor(CMD_UPPER, upper)
    start_position_motor(CMD_LOWER_F, frame)
    with state_lock:
        lower_stop_sync_state = LOWER_STOP_SYNC_IDLE
    return xbee_fwd(CMD_LOWER_B, blind)

def _handle_local_all(cmd_id, val, source):
    if cmd_id == CMD_ALL:
        with state_lock: blind = current_positions.get(CMD_LOWER_B, 0)
        upper = app_to_raw_position(CMD_UPPER, val) if source == 'BLE' else val
        frame = app_to_raw_position(CMD_LOWER_F, val) if source == 'BLE' else val
        safe = get_safe_position_targets(upper, frame, blind)
        if safe is None: return False
        for mid, target in zip((CMD_UPPER, CMD_LOWER_F), safe[:2]):
            if not start_position_motor(mid, set_position_target(mid, target)): return False
        return True
    if val in (DIR_TOGGLE_UP, DIR_TOGGLE_DOWN):
        requested = DIR_UP if val == DIR_TOGGLE_UP else DIR_DOWN
        active = []
        with motor_lock:
            for mid in (CMD_UPPER, CMD_LOWER_F):
                node = motor_nodes.get(mid)
                if node and node.mode in (1, 2):
                    direction = node.dir
                    if direction == DIR_STOP and node.mode == 1:
                        direction = DIR_DOWN if node.tgt > node.hal.pos else DIR_UP if node.tgt < node.hal.pos else DIR_STOP
                    if direction != DIR_STOP: active.append(direction)
        val = DIR_STOP if active and all(direction == requested for direction in active) else requested
    with motor_lock:
        for local_cmd in (CMD_DIR_UPPER, CMD_DIR_LOWER_F):
            _handle_command(local_cmd, val, source)
        group = object() if val == DIR_UP else None
        for mid in (CMD_UPPER, CMD_LOWER_F):
            if mid in motor_nodes: motor_nodes[mid].group_up = group
    return True


def handle_command(cmd_id, val, source="BLE"):
    global lower_stop_sync_state, lower_stop_checkpoint, stop_epoch, command_epoch
    global collision_descent_cap
    if _config_updating and cmd_id != CMD_STOP:
        log('[CONFIG] 설정 전환 중: 새 명령을 다시 보내세요')
        return False
    if calibration_active and cmd_id != CMD_STOP:
        log(f'[CALIB] 위치 오차 보정 중: {source} 명령 무시 (정지만 허용)')
        return False
    if LOCAL_ONLY and cmd_id in (CMD_LOWER_B, CMD_DIR_LOWER_B, CMD_PRESET_EXEC):
        log("[LOCAL_ONLY] 하단 명령/세 축 프리셋 실행은 사용할 수 없습니다")
        return False
    if cmd_id == CMD_STOP:
        prev = getattr(_cmd_ctx, 'epoch', None); _cmd_ctx.epoch = None
        try:
            with motor_lock:
                stop_epoch += 1; command_epoch += 1
                stop_local()
            with state_lock:
                lower_stop_sync_state = LOWER_STOP_SYNC_IDLE if LOCAL_ONLY else LOWER_STOP_SYNC_WAIT_ACK
                lower_stop_checkpoint = not LOCAL_ONLY
                manual_directions[CMD_LOWER_B] = DIR_STOP
                target_positions[CMD_LOWER_B] = current_positions.get(CMD_LOWER_B, 0)
            sent = True if LOCAL_ONLY else xbee_fwd(CMD_STOP, 0)
            if not LOCAL_ONLY: start_lower_stop_resend()
            saved = save_state()
            return sent and saved
        finally:
            _cmd_ctx.epoch = prev
    motion = (cmd_id in (CMD_UPPER, CMD_LOWER_F, CMD_LOWER_B, CMD_ALL, CMD_PRESET_EXEC)
              or cmd_id in (CMD_DIR_UPPER, CMD_DIR_LOWER_F, CMD_DIR_LOWER_B, CMD_DIR_ALL) and val != DIR_STOP)
    if motion and not motion_config.ready:
        log('[CONFIG] 구동 차단: motion_config.json 미입력 항목: ' + motion_config.reason)
        return False
    if motion and ((not link_ready and not LOCAL_ONLY) or local_fault or any(not n.reference_valid for n in motor_nodes.values())):
        # 구동 허용 조건은 유지하고 실제로 막힌 조건만 표시한다. 회로가 정상이더라도
        # 구버전 Nano는 새 동기화 응답을 보내지 못한다. ASCII 코드는 한글이 깨지는
        # 터미널에서도 원인을 구분하기 위한 식별자이며 강제 구동 옵션이 아니다.
        reasons = []
        if not link_ready and not LOCAL_ONLY:
            reasons.append("[LOWER_SYNC_PENDING] 하단 동기화 미완료: Nano의 lower_body.py, motion_safety.py, 동일 motion_config.json 및 XBee 응답 확인")
        missing = [CMD_NAMES.get(mid, str(mid)) for mid, node in motor_nodes.items() if not node.reference_valid]
        if missing:
            reasons.append("[LOCAL_REFERENCE_MISSING] 기준 위치 미등록: " + ', '.join(missing)
                           + "; 실제 기구의 설정된 홈 위치를 확인한 첫 등록에만 --initialize-home 사용")
        if local_fault:
            reasons.append("[LOCAL_FAULT] 제어 스레드 고장 기록: 앞선 모터/RF 오류를 해결한 뒤 재시작 필요")
        log("이동 차단: " + ' | '.join(reasons))
        return False
    with motor_lock:
        accepted_epoch = stop_epoch
        if motion: command_epoch += 1
        if (cmd_id in (CMD_LOWER_F, CMD_ALL)
                or (cmd_id in (CMD_DIR_LOWER_F, CMD_DIR_ALL) and val != DIR_DOWN)):
            with collision_lock: collision_descent_cap = None
        for node in motor_nodes.values():
            node.rev += 1
            if motion or cmd_id in (CMD_DIR_UPPER, CMD_DIR_LOWER_F, CMD_DIR_ALL): node.group_up = None
        if cmd_id == CMD_DIR_LOWER_F and CMD_LOWER_F in motor_nodes:
            # 동시 하강 예약 해제와 프레임 방향 변경 사이에 이전 예약을 다시 잡지 않게 한다.
            return _dispatch(_handle_command, cmd_id, val, source)
        if cmd_id == CMD_DIR_ALL:
            # 명령 접수부터 두 축 등록까지 잠금을 유지해 STOP 이후 재시작 틈을 없앤다.
            return _dispatch(_handle_local_all if LOCAL_ONLY else _handle_command, cmd_id, val, source)
    if LOCAL_ONLY and cmd_id == CMD_ALL:
        return _dispatch(_handle_local_all, cmd_id, val, source, accepted_epoch=accepted_epoch)
    return _dispatch(_handle_command, cmd_id, val, source, accepted_epoch=accepted_epoch)


def _handle_command(cmd_id, val, source="BLE"):
    global lower_stop_sync_state, lower_direction_change_pending
    cmd_name = CMD_NAMES.get(cmd_id, f"0x{cmd_id:02x}")
    log(f"[{source}] 수신: [0x{cmd_id:02x}, 0x{val:02x}] ({cmd_name}, val={val})")

    # 2) ALL POSITION
    if cmd_id == CMD_ALL:
        target = max(0, min(100, int(val)))
        if source == 'BLE':
            return apply_positions_direct(*(app_to_raw_position(mid, target)
                                            for mid in (CMD_UPPER, CMD_LOWER_F, CMD_LOWER_B)))
        return apply_positions_direct(target, target, target)

    # 3) ALL DIRECTION
    if cmd_id == CMD_DIR_ALL:
        if val in (DIR_TOGGLE_UP, DIR_TOGGLE_DOWN):
            requested = DIR_UP if val == DIR_TOGGLE_UP else DIR_DOWN

            # 현재 움직이는 모터들의 실제 방향을 수집한다.
            # 모두 요청 방향이면 같은 방향 재입력이므로 정지하고,
            # 하나라도 반대 방향이면 전체를 요청 방향으로 즉시 전환한다.
            active_directions = []
            with motor_lock:
                for mid in (CMD_UPPER, CMD_LOWER_F):
                    node = motor_nodes.get(mid)
                    if node and node.mode in (1, 2):
                        direction = node.dir
                        if direction == DIR_STOP and node.mode == 1:
                            if node.tgt > node.hal.pos:
                                direction = DIR_DOWN
                            elif node.tgt < node.hal.pos:
                                direction = DIR_UP
                        if direction != DIR_STOP:
                            active_directions.append(direction)
            with state_lock:
                lower_current_direction = manual_directions.get(
                    CMD_LOWER_B,
                    DIR_STOP
                )
                if lower_current_direction != DIR_STOP:
                    active_directions.append(lower_current_direction)
                stop_sync_pending = (
                    lower_stop_sync_state != LOWER_STOP_SYNC_IDLE
                )

            same_direction_toggle = (
                bool(active_directions)
                and all(direction == requested for direction in active_directions)
                and not stop_sync_pending
            )

            if same_direction_toggle:
                log("전체: 같은 방향 토글 → 모든 모터 현재 위치에서 정지")
                for mid in (CMD_UPPER, CMD_LOWER_F):
                    node = motor_nodes.get(mid)
                    if node:
                        with motor_lock:
                            node.mot.stop()
                            stop_position = node.hal.pos
                            node.mode = 0
                            node.dir = DIR_STOP
                            node.tgt = stop_position
                        with state_lock:
                            current_positions[mid] = stop_position
                            manual_directions[mid] = DIR_STOP
                            target_positions[mid] = stop_position
                with state_lock:
                    lower_stop_sync_state = LOWER_STOP_SYNC_WAIT_ACK
                    lower_direction_change_pending = None
                    manual_directions[CMD_LOWER_B] = DIR_STOP
                    target_positions[CMD_LOWER_B] = current_positions.get(CMD_LOWER_B, 0)
                xbee_fwd(CMD_DIR_ALL, DIR_STOP)
            else:
                is_reverse = any(
                    direction != requested
                    for direction in active_directions
                )
                action = "반대 방향 전환" if is_reverse else "방향 시작"
                log(
                    f"전체: {action} → "
                    f"{'UP' if requested == DIR_UP else 'DOWN'}"
                )
                group = object() if requested == DIR_UP else None
                for mid in (CMD_UPPER, CMD_LOWER_F):
                    node = motor_nodes.get(mid)
                    if node:
                        with motor_lock:
                            local_current_direction = node.dir
                            if local_current_direction == DIR_STOP and node.mode == 1:
                                if node.tgt > node.hal.pos:
                                    local_current_direction = DIR_DOWN
                                elif node.tgt < node.hal.pos:
                                    local_current_direction = DIR_UP
                            local_reverse = (
                                node.mode in (1, 2)
                                and local_current_direction not in (
                                    DIR_STOP,
                                    requested
                                )
                            )
                            if local_reverse:
                                node.mot.stop()
                                transition_position = node.hal.pos
                                node.tgt = transition_position
                            node.controller.reset()
                            node.hal.dir = -1 if requested == DIR_UP else 1
                            node.dir = requested
                            node.mode = 2
                            node.group_up = group
                        if local_reverse:
                            with state_lock:
                                current_positions[mid] = transition_position
                                target_positions[mid] = transition_position
                    with state_lock:
                        manual_directions[mid] = requested
                with state_lock:
                    lower_stop_sync_state = LOWER_STOP_SYNC_IDLE
                    lower_direction_change_pending = (
                        requested
                        if lower_current_direction not in (DIR_STOP, requested)
                        else None
                    )
                    manual_directions[CMD_LOWER_B] = requested
                xbee_fwd(CMD_DIR_ALL, requested)
            return

        if val in (DIR_UP, DIR_DOWN):
            group = object() if val == DIR_UP else None
            for mid in (CMD_UPPER, CMD_LOWER_F):
                node = motor_nodes.get(mid)
                if node:
                    with motor_lock:
                        node.controller.reset(); node.dir = val; node.mode = 2; node.group_up = group
                with state_lock: manual_directions[mid] = val
            xbee_fwd(CMD_DIR_ALL, val)
            with state_lock:
                lower_stop_sync_state = LOWER_STOP_SYNC_IDLE
                manual_directions[CMD_LOWER_B] = val
            log(f"전체 모터 {'올림' if val == DIR_UP else '내림'}")
        elif val == DIR_STOP:
            for mid in (CMD_UPPER, CMD_LOWER_F):
                node = motor_nodes.get(mid)
                if node:
                    with motor_lock: node.mode = 0; node.dir = DIR_STOP; node.mot.stop(); node.tgt = node.hal.pos
                with state_lock:
                    manual_directions[mid] = DIR_STOP
                    target_positions[mid] = current_positions.get(mid, 0)
            with state_lock:
                lower_stop_sync_state = LOWER_STOP_SYNC_WAIT_ACK
                manual_directions[CMD_LOWER_B] = DIR_STOP
                target_positions[CMD_LOWER_B] = current_positions.get(CMD_LOWER_B, 0)
            xbee_fwd(CMD_DIR_ALL, DIR_STOP)
            log("전체 모터 정지")
        else:
            log(f"알 수 없는 전체 방향 값: 0x{val:02x}")
        return

    # 4) POSITION
    if cmd_id in (CMD_UPPER, CMD_LOWER_F, CMD_LOWER_B):
        target = app_to_raw_position(cmd_id, val) if source == 'BLE' else val
        tgt = set_position_target(cmd_id, target)
        if cmd_id in (CMD_UPPER, CMD_LOWER_F):
            if _within_idle_target_tolerance(cmd_id, tgt): return
            start_position_motor(cmd_id, tgt)
        else:
            with state_lock:
                lower_stop_sync_state = LOWER_STOP_SYNC_IDLE
            xbee_fwd(cmd_id, tgt)
        return

    # 5) DIRECTION
    if cmd_id in (CMD_DIR_UPPER, CMD_DIR_LOWER_F, CMD_DIR_LOWER_B):
        pos_cmd = DIR_TO_POS_CMD[cmd_id]
        if pos_cmd in motor_nodes:
            with motor_lock: motor_nodes[pos_cmd].group_up = None
        if val in (DIR_TOGGLE_UP, DIR_TOGGLE_DOWN):
            requested = DIR_UP if val == DIR_TOGGLE_UP else DIR_DOWN
            if pos_cmd in motor_nodes:
                node = motor_nodes[pos_cmd]
                with motor_lock:
                    is_moving = node.mode in (1, 2)
                    curr_dir = node.dir
                    if curr_dir == DIR_STOP and node.mode == 1:
                        if node.tgt > node.hal.pos:
                            curr_dir = DIR_DOWN
                        elif node.tgt < node.hal.pos:
                            curr_dir = DIR_UP
            else:
                with state_lock:
                    curr_dir = manual_directions.get(pos_cmd, DIR_STOP)
                    is_moving = (
                        curr_dir != DIR_STOP
                        or lower_stop_sync_state != LOWER_STOP_SYNC_IDLE
                    )
            log(f"[TOGGLE] {CMD_NAMES.get(cmd_id, '?')}: current={curr_dir}, requested={requested}")

            # 하단 원격 모터는 RPi의 복제 상태로 STOP/반전을 결정하지 않는다.
            # 원래 토글값을 그대로 보내 실제 모터 방향을 가진 Nano가 판단해야
            # E1 방향 상태가 한 프레임 늦어도 반대 입력이 STOP으로 오판되지 않는다.
            if pos_cmd == CMD_LOWER_B:
                with state_lock:
                    if is_moving and curr_dir == requested:
                        lower_stop_sync_state = LOWER_STOP_SYNC_WAIT_ACK
                        lower_direction_change_pending = None
                    elif is_moving:
                        lower_stop_sync_state = LOWER_STOP_SYNC_IDLE
                        lower_direction_change_pending = requested
                    else:
                        lower_stop_sync_state = LOWER_STOP_SYNC_IDLE
                        lower_direction_change_pending = None
                xbee_fwd(cmd_id, val)
                log(
                    f"{CMD_NAMES.get(cmd_id, '?')}: "
                    "토글 판단을 하단 Nano에 위임"
                )
                return

            if is_moving and curr_dir == requested:
                log(f"{CMD_NAMES.get(cmd_id, '?')}: 같은 방향 토글 → 현재 위치에서 정지")
                if pos_cmd in motor_nodes:
                    node = motor_nodes[pos_cmd]
                    with motor_lock:
                        node.mot.stop()
                        stop_position = node.hal.pos
                        node.mode = 0
                        node.dir = DIR_STOP
                        node.tgt = stop_position
                    with state_lock:
                        current_positions[pos_cmd] = stop_position
                        manual_directions[pos_cmd] = DIR_STOP
                        target_positions[pos_cmd] = stop_position
                else:
                    # 같은 방향 재입력은 하단에 STOP만 보내고,
                    # 실제 정지 위치는 Nano의 E1 STOP 다음 E0 보고로 확정한다.
                    with state_lock:
                        lower_stop_sync_state = LOWER_STOP_SYNC_WAIT_ACK
                        lower_direction_change_pending = None
                        manual_directions[pos_cmd] = DIR_STOP
                        target_positions[pos_cmd] = current_positions.get(pos_cmd, 0)
                    xbee_fwd(cmd_id, DIR_STOP)
            else:
                is_reverse = is_moving and curr_dir != requested
                action = "반대 방향 전환" if is_reverse else "STOP에서 시작"
                log(
                    f"{CMD_NAMES.get(cmd_id, '?')}: {action} → "
                    f"{'UP' if requested == DIR_UP else 'DOWN'}"
                )
                if pos_cmd in motor_nodes:
                    node = motor_nodes[pos_cmd]
                    with motor_lock:
                        if is_reverse:
                            node.mot.stop()
                            transition_position = node.hal.pos
                            node.tgt = transition_position
                        node.controller.reset()
                        node.hal.dir = -1 if requested == DIR_UP else 1
                        node.dir = requested
                        node.mode = 2
                    if is_reverse:
                        with state_lock:
                            current_positions[pos_cmd] = transition_position
                            target_positions[pos_cmd] = transition_position
                else:
                    with state_lock:
                        lower_stop_sync_state = LOWER_STOP_SYNC_IDLE
                        lower_direction_change_pending = (
                            requested if is_reverse else None
                        )
                    xbee_fwd(cmd_id, requested)
                with state_lock:
                    manual_directions[pos_cmd] = requested
            return

        if val in (DIR_UP, DIR_DOWN):
            log(f"{CMD_NAMES.get(cmd_id, '?')}: {'올림' if val == DIR_UP else '내림'}")
            if pos_cmd in motor_nodes:
                with motor_lock:
                    node = motor_nodes[pos_cmd]
                    node.controller.reset(); node.dir = val; node.mode = 2
            else: xbee_fwd(cmd_id, val)
            with state_lock:
                if pos_cmd == CMD_LOWER_B:
                    lower_stop_sync_state = LOWER_STOP_SYNC_IDLE
                manual_directions[pos_cmd] = val
        elif val == DIR_STOP:
            log(f"{CMD_NAMES.get(cmd_id, '?')}: 정지")
            if pos_cmd in motor_nodes:
                with motor_lock:
                    node = motor_nodes[pos_cmd]
                    node.mode = 0; node.dir = DIR_STOP; node.mot.stop()
                    node.tgt = node.hal.pos
            else:
                with state_lock:
                    lower_stop_sync_state = LOWER_STOP_SYNC_WAIT_ACK
                xbee_fwd(cmd_id, DIR_STOP)
            with state_lock:
                manual_directions[pos_cmd] = DIR_STOP
                target_positions[pos_cmd] = current_positions.get(pos_cmd, 0)
        else:
            log(f"알 수 없는 방향 값: 0x{val:02x}")
        return

    # 6) PRESET SAVE
    if cmd_id == CMD_PRESET_SAVE:
        if val < 1 or val > MAX_PRESETS:
            log(f"프리셋 번호 범위 초과: {val}")
            return
        ok, reason = _capture_preset(val)
        if ok: notify_presets_updated()
        else: log('프리셋 저장 거부: ' + reason)
        return ok

    # 7) PRESET EXEC
    if cmd_id == CMD_PRESET_EXEC:
        if val < 1 or val > MAX_PRESETS:
            log(f"프리셋 번호 범위 초과: {val}")
            return
        p_num = str(val)
        with state_lock: p = copy.deepcopy(presets.get(p_num))
        positions = preset_saved_positions(p)
        if positions is None:
            # 이름/아이콘만 있거나 위치 저장이 실패한 슬롯을 0,0,0으로 움직이지 않는다.
            log(f"프리셋 {val}번 위치가 저장되지 않음 -- 실행 안 함")
            return
        log(f"프리셋 {val} 실행: 상단={positions[0]} 프레임={positions[1]} 하단={positions[2]}")
        apply_positions_direct(*positions)
        return

    log(f"알 수 없는 Command ID: 0x{cmd_id:02x}")

# ==========================================
# 9. BLE 핸들러
# ==========================================
# 현재 연결된 중앙기기(스마트폰)의 device.Device 인스턴스.
# signal_handler에서 종료 시 명시적으로 disconnect()하기 위해 보관한다
# (advertisement 등록 해제만으로는 이미 맺어진 연결 자체는 안 끊긴다).
connected_central = None
# 현재 사용자(주인)로 인정된 폰의 주소(대문자 'XX:XX:...').
# 동시에 여러 대가 붙었을 때 "먼저 연결된 한 대"만 남기는 판단에 쓴다.
connected_central_addr = None
# 나중에 들어와서 끊어야 하는 기기를 확인할 간격(초)과 최대 재시도 횟수.
EXTRA_CENTRAL_RECHECK_SEC = 1
EXTRA_CENTRAL_MAX_RETRIES = 3
# 주인 폰이 실제로 아직 연결돼 있는지 확인하는 주기(초). 끊김 이벤트가 누락돼도
# 이 주기 안에 감지해서 광고를 다시 켠다(안 그러면 아무도 연결할 수 없게 된다).
CENTRAL_WATCH_SEC = 5


def _capture_preset(slot, expected=None, extra=None, generation=None):
    """현재 실제 위치를 slot에 저장한다. extra는 위치와 같은 한 번의 저장에 함께
    기록할 필드(이름/아이콘/저장 결과), generation은 이 저장이 속한 이동 명령의
    command_epoch -- 그 사이 다른 이동 명령이 들어왔으면 저장하지 않는다."""
    if type(slot) is not int or not 1 <= slot <= MAX_PRESETS: return False, 'invalid_slot'
    if expected is not None and (len(expected) != 3 or any(type(v) is not int or not 0 <= v <= 100 for v in expected)):
        return False, 'invalid_positions'
    if calibration_active: return False, 'calibrating'
    with motor_lock:
        if generation is not None and generation != command_epoch: return False, 'interrupted'
        if not link_ready or local_fault: return False, 'link_unavailable'
        if any(mid not in motor_nodes for mid in (CMD_UPPER, CMD_LOWER_F)): return False, 'reference_missing'
        if any(not n.reference_valid for n in motor_nodes.values()): return False, 'reference_missing'
        if any(n.mode != 0 for n in motor_nodes.values()) or lower_moving: return False, 'moving'
        with state_lock:
            if not valid_state(lower_state) or lower_state['geom'] != link_geom: return False, 'lower_state_unavailable'
            if (lower_state.get('moving') or lower_state.get('direction', DIR_STOP) != DIR_STOP
                    or manual_directions.get(CMD_LOWER_B, DIR_STOP) != DIR_STOP
                    or abs(target_positions.get(CMD_LOWER_B, lower_state['pos']) - lower_state['pos']) > 1):
                return False, 'moving'
            if lower_stop_sync_state != LOWER_STOP_SYNC_IDLE or lower_stop_checkpoint: return False, 'stop_pending'
            actual = tuple(motor_nodes[mid].hal.precise_pos if mid in motor_nodes else lower_state['pos']
                           for mid in (CMD_UPPER, CMD_LOWER_F, CMD_LOWER_B))
            app_actual = tuple(app_position_byte(mid, pos) for mid, pos in
                               zip((CMD_UPPER, CMD_LOWER_F, CMD_LOWER_B), actual))
            if expected is not None and any(abs(a - b) > 1.0 + 1e-9 for a, b in zip(app_actual, expected)):
                return False, 'position_changed'
            key = str(slot); previous = copy.deepcopy(presets.get(key)); generation = command_epoch
            item = dict(previous or {}, upper=actual[0], frame=actual[1],
                        blind=actual[2], position_saved=True, **(extra or {}))
            presets[key] = item
    interrupted = False
    try: saved = save_state()
    except _Superseded: saved = False; interrupted = True
    if saved and generation == command_epoch and _cmd_current(): return True, ''
    prev = getattr(_cmd_ctx, 'epoch', None); _cmd_ctx.epoch = None
    try:
        with state_lock:
            if presets.get(key) is item:
                if previous is None: presets.pop(key, None)
                else: presets[key] = previous
        if saved: save_state()
    finally:
        _cmd_ctx.epoch = prev
    return False, 'interrupted' if saved or interrupted else 'save_failed'


# ── 프리셋 저장(파이 완결형) ─────────────────────────────────────────────
# 앱은 {"op":"save","req":요청번호,"id":슬롯,"upper","frame","blind"(앱 %),
# "name","icon"} 하나만 보낸다. 파이는 목표로 이동시키고, 세 축이 모두 멈춘 뒤
# 실제 위치가 목표와 맞는지 확인해 위치+이름+아이콘을 한 번에 저장한다.
# 진행 상태/결과는 슬롯의 save_result({req, status: pending|ok|failed, reason})에
# 기록(state.json)하고 프리셋 목록 Notify로 알린다 -- 앱 연결이 중간에 끊겨도
# 끝까지 진행되고, 앱은 다시 연결됐을 때 받은 목록에서 결과를 확인한다.

def _set_preset_save_result(slot, req, status, reason=''):
    """slot의 저장 결과를 기록하고 알린다. pending이 아닌 결과는 그 슬롯이 아직
    이 req를 기다리는 중일 때만 기록한다(새 저장 요청이 이미 덮어쓴 경우 그대로 둔다)."""
    key = str(slot)
    with state_lock:
        p = presets.get(key)
        if status != 'pending':
            current = (p or {}).get('save_result') if isinstance(p, dict) else None
            if not isinstance(current, dict) or current.get('req') != req: return False
        presets[key] = dict(p if isinstance(p, dict) else {}, save_result=dict(req=req, status=status, reason=reason))
    save_state()
    notify_presets_updated()
    return True


def _preset_save_blocked_reason():
    if LOCAL_ONLY: return 'local_only'
    if calibration_active: return 'calibrating'
    if _config_updating or not motion_config.ready: return 'config_unavailable'
    if not link_ready or local_fault: return 'link_unavailable'
    if any(mid not in motor_nodes for mid in (CMD_UPPER, CMD_LOWER_F)): return 'reference_missing'
    if any(not n.reference_valid for n in motor_nodes.values()): return 'reference_missing'
    return None


def _parse_preset_save_request(data):
    req = data.get('req'); slot = data.get('id')
    if type(req) is not int or not 0 < req < (1 << 32): return None
    if type(slot) is not int or not 1 <= slot <= MAX_PRESETS: return None
    target = tuple(data.get(key) for key in ('upper', 'frame', 'blind'))
    if any(type(v) not in (int, float) or not math.isfinite(v) or not 0 <= v <= 100 for v in target): return None
    name = data.get('name', ''); icon = data.get('icon', '')
    if not isinstance(name, str) or not isinstance(icon, str): return None
    return req, slot, target, name[:20], icon[:40]


def request_preset_save(data):
    parsed = _parse_preset_save_request(data)
    if parsed is None:
        log(f"프리셋 저장 요청 형식 오류: {data!r}")
        req, slot = data.get('req'), data.get('id')
        if type(req) is int and type(slot) is int and 1 <= slot <= MAX_PRESETS:
            _set_preset_save_result(slot, req, 'pending')
            _set_preset_save_result(slot, req, 'failed', 'invalid_request')
        return
    req, slot, target, name, icon = parsed
    with state_lock:
        current = (presets.get(str(slot)) or {}).get('save_result')
    if isinstance(current, dict) and current.get('req') == req:
        # 같은 요청이 다시 왔다(쓰기 응답 유실 후 재전송 등) -- 다시 실행하지 않고 현재 상태만 알린다.
        notify_presets_updated()
        return
    _set_preset_save_result(slot, req, 'pending')
    log(f"프리셋 {slot} 저장 요청(req={req}): 앱 목표 상단={target[0]} 프레임={target[1]} 하단={target[2]}")

    try:
        reason = _preset_save_blocked_reason()
        if reason is None:
            raw = tuple(app_to_raw_position(mid, value)
                        for mid, value in zip((CMD_UPPER, CMD_LOWER_F, CMD_LOWER_B), target))
            # 하단 블라인드는 Nano에 정수 %로만 전달된다(_wire_percent는 내림). 내림이면 앱 기준
            # 1%가 깎여 저장되므로 가장 가까운 정수로 맞춰 보낸다. 안전 상한은 아래
            # get_safe_position_targets가 그대로 다시 적용한다.
            raw = (raw[0], raw[1], float(math.floor(raw[2] + 0.5)))
            if get_safe_position_targets(*raw) is None: reason = 'unsafe_target'
        if reason is None:
            accepted, generation = mark_motion_command()
            if not _dispatch(_apply_positions_direct, *raw, accepted_epoch=accepted): reason = 'start_failed'
        if reason is None:
            # 실제로 향하는 목표(안전거리/기구 범위 제한 반영)를 앱 % 정수로 기억해 둔다.
            # 하단 블라인드는 Nano에 정수 %로 전달되므로(_wire_percent) 그 값으로 비교한다.
            with state_lock:
                goal = (target_positions[CMD_UPPER], target_positions[CMD_LOWER_F],
                        _wire_percent(target_positions[CMD_LOWER_B]))
            expected = tuple(app_position_byte(mid, value)
                             for mid, value in zip((CMD_UPPER, CMD_LOWER_F, CMD_LOWER_B), goal))
            threading.Thread(target=_preset_save_worker, name='preset-save', daemon=True,
                             args=(req, slot, accepted, generation, expected, name, icon)).start()
            return
    except Exception as e:
        # 여기서 빠져나가면 pending이 재시작 전까지 남으므로 반드시 실패로 마무리한다.
        log(f"프리셋 {slot} 저장 시작 오류: {e}")
        reason = 'error'
    log(f"프리셋 {slot} 저장 시작 실패: {reason}")
    _set_preset_save_result(slot, req, 'failed', reason)


def _preset_save_worker(req, slot, accepted, generation, expected, name, icon):
    key = str(slot)
    deadline = time.monotonic() + PRESET_SAVE_TIMEOUT_SEC
    mismatch_since = None
    extra = dict(name=name, icon=icon, save_result=dict(req=req, status='ok', reason=''))
    reason = 'timeout'
    try:
        while True:
            time.sleep(PRESET_SAVE_POLL_SEC)
            with state_lock:
                result = (presets.get(key) or {}).get('save_result')
            if not isinstance(result, dict) or result.get('req') != req: return  # 새 저장 요청이 이어받음
            if generation != command_epoch or accepted != stop_epoch:
                reason = 'interrupted'; break
            with collision_lock:
                lower_queued = bool(collision_jobs)  # 안전거리 때문에 하단 블라인드 명령이 아직 대기 중
            if lower_queued:
                ok, why = False, 'moving'
            else:
                outcome = _dispatch(_capture_preset, slot, expected, extra, generation, accepted_epoch=accepted)
                ok, why = outcome if isinstance(outcome, tuple) else (False, 'interrupted')
            if ok:
                log(f"프리셋 {slot} 저장 완료(req={req}): 앱 기준 {expected}")
                notify_presets_updated()
                return
            now = time.monotonic()
            if why == 'position_changed':
                mismatch_since = mismatch_since or now
                if now - mismatch_since < PRESET_SAVE_SETTLE_SEC: continue
                reason = why; break
            mismatch_since = None
            if why in PRESET_SAVE_WAIT_REASONS:
                if now < deadline: continue
                reason = 'timeout'; break
            reason = why; break
    except Exception as e:
        log(f"프리셋 {slot} 저장 대기 오류: {e}")
        reason = 'error'
    log(f"프리셋 {slot} 저장 실패(req={req}): {reason}")
    _set_preset_save_result(slot, req, 'failed', reason)

def _central_is_connected(dev):
    """bluezero Device가 아직 실제로 연결돼 있는지.
    True/False = 확인됨, None = 확인 실패(일시적인 D-Bus 오류 등).
    BlueZ에서 기기 객체가 이미 사라졌으면(UnknownObject) 끊긴 것(False)으로 본다."""
    try:
        return bool(dev.connected)
    except Exception as e:
        name = getattr(e, 'get_dbus_name', lambda: '')() or ''
        if 'UnknownObject' in name or 'UnknownObject' in str(e):
            return False
        return None


def _watch_central(dev, addr):
    """주인 폰의 연결 상태를 주기적으로 확인한다. 끊김 이벤트(on_disconnect)가
    누락돼 주인 자리와 '광고 꺼짐' 상태가 계속 남는 걸 막는 안전장치."""
    def _tick():
        if connected_central_addr != addr:
            return False  # 주인이 바뀌었거나 정상적으로 끊김 → 감시 종료
        state = _central_is_connected(dev)
        if state is False:
            log(f"사용자({addr}) 끊김 이벤트 누락 감지 → 연결 끊김으로 처리")
            on_disconnect(None, addr)
            return False
        return True  # 연결 중이거나 확인 실패 → 다음 주기에 다시 확인
    try:
        from gi.repository import GLib
        GLib.timeout_add_seconds(CENTRAL_WATCH_SEC, _tick)
    except Exception as e:
        log(f"연결 감시 타이머 시작 실패: {e}")


def _reject_extra_central(dev, addr, attempt=1):
    """이미 사용 중인 폰이 있을 때 나중에 들어온 폰의 연결을 끊는다.
    끊기 요청이 실패하거나 아직 연결이 남아 있으면 잠시 뒤 다시 시도한다
    (최종적으로 한 대만 남게 하는 게 목적)."""
    try:
        dev.disconnect()
    except Exception as e:
        log(f"추가 연결 해제 요청 실패({attempt}회차): {addr} {e}")

    def _recheck():
        # 그 사이 주인이 나가서 이 기기가 새 주인이 됐으면 건드리지 않는다
        if connected_central_addr == addr:
            return False
        if _central_is_connected(dev) is not False:
            if attempt < EXTRA_CENTRAL_MAX_RETRIES:
                _reject_extra_central(dev, addr, attempt + 1)
            else:
                log(f"추가 연결 해제 실패: {addr} ({EXTRA_CENTRAL_MAX_RETRIES}회 시도)")
        return False  # GLib 타이머 1회만 실행

    try:
        from gi.repository import GLib
        GLib.timeout_add_seconds(EXTRA_CENTRAL_RECHECK_SEC, _recheck)
    except Exception as e:
        log(f"추가 연결 재확인 예약 실패: {e}")


def on_connect(device):
    global connected_central, connected_central_addr
    try:
        addr = str(device.address).upper()
    except Exception as e:
        log(f"연결된 기기 주소 확인 실패: {e}")
        return

    # bluezero는 같은 연결에 대해 on_connect를 두 번 부를 수 있다
    # (InterfacesAdded + PropertiesChanged). 이미 주인인 기기면 무시한다.
    if connected_central_addr == addr:
        return

    # ⚠️ 한 번에 한 대만 사용: 먼저 연결된 폰을 유지하고, 나중에 들어온 폰은 끊는다.
    # on_connect/on_disconnect는 GLib 메인루프에서 한 번에 하나씩 실행되므로
    # 여러 대가 거의 동시에 붙어도 반드시 한 대만 주인이 된다.
    if connected_central is not None:
        # 확인에 실패(None)해도 사용 중으로 본다 → 두 대가 남는 일은 만들지 않는다
        if _central_is_connected(connected_central) is not False:
            log(f"이미 사용 중({connected_central_addr}) → 나중에 연결된 {addr} 연결 해제")
            _reject_extra_central(device, addr)
            return
        # 안전장치: 주인의 끊김 이벤트가 누락돼 자리만 남아 있던 경우.
        # 그대로 두면 아무도 연결할 수 없으므로 새 기기를 주인으로 받는다.
        log(f"이전 사용자({connected_central_addr})는 이미 끊겨 있음 → {addr}를 새 사용자로 받음")

    connected_central = device
    connected_central_addr = addr
    with preset_save_lock: _preset_save_cache.clear()
    log("스마트폰 연결됨: " + addr)
    _watch_central(device, addr)
    # 한 번에 한 대만 연결되도록, 연결되는 즉시 광고를 멈춘다.
    # 광고가 안 뜨면 다른 폰은 애초에 기기를 발견하지 못해 연결을 시도할 수 없다.
    if ble_app is not None:
        try:
            ble_app.ad_manager.unregister_advertisement(ble_app.advert)
        except Exception as e:
            log(f"광고 중지 실패: {e}")

def on_disconnect(adapter_address, device_address):
    global connected_central, connected_central_addr
    addr = str(device_address).upper()
    # 주인이 아닌 기기(위에서 끊어낸 추가 연결)가 끊긴 것이면 주인 상태와 광고는
    # 그대로 둔다. 예전처럼 무조건 광고를 다시 켜면 주인이 연결된 채로 또 다른
    # 폰이 들어올 수 있었다.
    if connected_central_addr is not None and addr != connected_central_addr:
        log(f"추가 연결 끊김: {addr} (사용 중: {connected_central_addr})")
        return
    connected_central = None
    connected_central_addr = None
    with preset_save_lock: _preset_save_cache.clear()
    log("연결 끊김: " + addr)
    # 보정 중 연결이 끊기면 누르던 버튼의 '손 뗌'이 영영 안 오므로 바로 멈추고 해제한다.
    calibration_exit(notify=False)
    # 연결이 끊겼으니 다음 사람이 연결할 수 있도록 광고를 다시 켠다.
    if ble_app is not None:
        try:
            ble_app.ad_manager.register_advertisement(ble_app.advert, {})
        except Exception as e:
            log(f"광고 재시작 실패: {e}")

def on_write(value, options):
    try:
        data = bytes(value)
        if len(data) != 2:
            log(f"BLE 패킷 길이 오류: {len(data)}바이트")
            return
        handle_command(data[0], data[1], source="BLE")
    except Exception as e:
        log(f"BLE 데이터 해석 오류: {e}")

# ==========================================
# 10. RF433 수신
# ==========================================
def rf_should_process(code, cmd_id, val):
    """
    RF 중복 패킷 처리.

    one-shot 명령:
        같은 RF 코드가 RF_ONE_SHOT_DEBOUNCE 이내 반복되면 무시한다.
        시간이 지나면 같은 명령도 다시 허용한다.

    방향 명령:
        동일 방향 패킷을 짧은 시간 동안 디바운싱하되,
        서로 다른 방향/모터 명령은 즉시 허용한다.
    """
    global last_rf_code, last_rf_time, last_rf_direction_code, last_rf_direction_time
    now = time.monotonic()
    is_toggle = (
        cmd_id in (CMD_DIR_UPPER, CMD_DIR_LOWER_F, CMD_DIR_LOWER_B, CMD_DIR_ALL)
        and val in (DIR_TOGGLE_UP, DIR_TOGGLE_DOWN)
    )

    if cmd_id == CMD_STOP: return True
    if cmd_id in RF_ONE_SHOT_CMDS or is_toggle:
        if code == last_rf_code and (now - last_rf_time) < RF_ONE_SHOT_DEBOUNCE:
            if RF_DUP_LOG: log(f"RF 중복 무시: 0x{code:06X} ({now - last_rf_time:.3f}s)")
            return False
        last_rf_code = code; last_rf_time = now
        return True

    if cmd_id in (CMD_DIR_UPPER, CMD_DIR_LOWER_F, CMD_DIR_LOWER_B, CMD_DIR_ALL):
        if code == last_rf_direction_code and (now - last_rf_direction_time) < RF_DIRECTION_DEBOUNCE:
            return False
        last_rf_direction_code = code; last_rf_direction_time = now
        return True

    return True

class _RFProtocol1Decoder:
    """RCSwitch protocol 1, 24 bits; GPIO event timestamps are in nanoseconds.

    0 = HIGH T / LOW 3T, 1 = HIGH 3T / LOW T, sync = HIGH T / LOW 31T.
    Require both sync boundaries, so a longer frame cannot become a 24-bit command.
    The first incomplete frame is skipped; the remote transmits four repeats.
    """

    def __init__(self, pulse_us=RF_PULSE_US, tolerance=0.45):
        self.pulse_us = pulse_us
        self.tolerance = tolerance
        self.lost_events = 0
        self.reset()

    def reset(self):
        self.previous = None
        self._reset_frame()

    def _reset_frame(self):
        self.pulses = []
        self.synced = False
        self.frame_pulse_us = self.pulse_us

    def _matches(self, actual, expected):
        return abs(actual - expected) <= expected * self.tolerance

    def feed_edge(self, timestamp_ns, sequence, ended_level):
        previous = self.previous
        self.previous = (timestamp_ns, sequence, ended_level)
        if previous is None:
            return None
        stamp, seq, level = previous
        if sequence != seq + 1 or timestamp_ns <= stamp or level == ended_level:
            self.lost_events += max(1, sequence - seq - 1)
            self._reset_frame()
            return None
        return self.feed(ended_level, (timestamp_ns - stamp) / 1000.0)

    def feed(self, level, duration_us):
        if level == 0 and self._matches(duration_us, 31 * self.pulse_us):
            result = None
            # 48 data pulses + the HIGH part of the closing sync.
            if (self.synced and len(self.pulses) == 49
                    and self._matches(self.pulses[-1], self.frame_pulse_us)):
                code = 0
                shorts = []
                for high, low in zip(self.pulses[:48:2], self.pulses[1:48:2]):
                    if (self._matches(high, self.frame_pulse_us)
                            and self._matches(low, 3 * self.frame_pulse_us)):
                        bit = 0
                    elif (self._matches(high, 3 * self.frame_pulse_us)
                          and self._matches(low, self.frame_pulse_us)):
                        bit = 1
                    else:
                        break
                    code = (code << 1) | bit
                    shorts.append(min(high, low))
                else:
                    shorts.sort()
                    result = (code, (shorts[11] + shorts[12]) / 2)
            self.pulses = []
            self.synced = True
            self.frame_pulse_us = duration_us / 31
            return result

        if not self.synced:
            return None
        expected_level = 1 if len(self.pulses) % 2 == 0 else 0
        if (level != expected_level or len(self.pulses) >= 49
                or not (self._matches(duration_us, self.frame_pulse_us)
                        or self._matches(duration_us, 3 * self.frame_pulse_us))):
            self._reset_frame()
            return None
        self.pulses.append(duration_us)
        return None


def _find_cc1101_chip(gpiod, pins):
    """RP1 labels and BCM line names avoid assuming gpiochip0 versus gpiochip4."""
    from pathlib import Path
    paths = ([Path(RF_GPIO_CHIP)] if RF_GPIO_CHIP
             else sorted(Path('/dev').glob('gpiochip*')))
    errors = []
    for path in paths:
        try:
            with gpiod.Chip(str(path)) as chip:
                info = chip.get_info()
                if ('rp1' in info.label.lower() and info.num_lines > max(pins)
                        and all(chip.get_line_info(pin).name == f'GPIO{pin}' for pin in pins)):
                    return str(path)
        except OSError as exc:
            errors.append(f'{path}: {exc}')
    raise RuntimeError('Pi 5 RP1 GPIO를 찾지 못함. gpiodetect/gpioinfo와 GPIO 권한 확인. '
                       + '; '.join(errors))


class _CC1101Receiver:
    """Receive-only CC1101, 26 MHz crystal, OOK asynchronous DATA on GDO0.

    SPI mode 0 is bit-banged only during configuration. RF pulse timing comes
    from libgpiod 2.x kernel edge events, not Python polling or SPI FIFO reads.
    All requested lines are owned exclusively by the RF worker thread.
    """

    def __init__(self):
        self.request = None
        self._spi_ready = False
        self.armed_ns = 0

    def _set(self, pin, high):
        self.request.set_value(pin, self._Value.ACTIVE if high else self._Value.INACTIVE)

    def _wait_ready(self):
        deadline = time.monotonic() + 0.2
        while self.request.get_value(RF_SPI_MISO_PIN) == self._Value.ACTIVE:
            if time.monotonic() >= deadline:
                raise TimeoutError('CC1101 MISO가 HIGH로 유지됨: 3.3V/GND/CSN/GOD1 배선 확인')
            time.sleep(0.0001)

    def _transfer_byte(self, byte):
        received = 0
        for bit in range(7, -1, -1):
            self._set(RF_SPI_MOSI_PIN, bool(byte & (1 << bit)))
            time.sleep(RF_SPI_HALF_PERIOD_SECONDS)
            self._set(RF_SPI_SCK_PIN, True)
            time.sleep(RF_SPI_HALF_PERIOD_SECONDS)
            received = ((received << 1)
                        | int(self.request.get_value(RF_SPI_MISO_PIN) == self._Value.ACTIVE))
            self._set(RF_SPI_SCK_PIN, False)
        return received

    def _transaction(self, data):
        try:
            self._set(RF_SPI_SCK_PIN, False)
            self._set(RF_SPI_CSN_PIN, False)
            self._wait_ready()
            return [self._transfer_byte(byte) for byte in data]
        finally:
            self._set(RF_SPI_CSN_PIN, True)
            self._set(RF_SPI_SCK_PIN, False)

    def _reset(self):
        # TI CC1101 datasheet 19.1.2: manual reset, each CS interval >= 40 us.
        self._set(RF_SPI_SCK_PIN, True)
        self._set(RF_SPI_MOSI_PIN, False)
        self._set(RF_SPI_CSN_PIN, False)
        time.sleep(0.001)
        self._set(RF_SPI_CSN_PIN, True)
        time.sleep(0.001)
        try:
            self._set(RF_SPI_CSN_PIN, False)
            self._wait_ready()
            self._set(RF_SPI_SCK_PIN, False)
            self._transfer_byte(0x30)  # SRES; never issue STX.
            self._wait_ready()
        finally:
            self._set(RF_SPI_CSN_PIN, True)
            self._set(RF_SPI_SCK_PIN, False)

    def _read_status(self, address):
        # Status addresses overlap strobes: BOTH READ and BURST bits are required.
        return self._transaction([address | 0xC0, 0])[1]

    def _stable_state(self):
        state = self._read_status(0x35) & 0x1F  # MARCSTATE
        for _ in range(4):
            next_state = self._read_status(0x35) & 0x1F
            if state == next_state:
                return state
            state = next_state
        return None

    def open(self):
        import gpiod
        from gpiod.line import Bias, Clock, Direction, Edge, Value
        if not hasattr(gpiod, 'request_lines'):
            raise RuntimeError('gpiod 2.x 필요: python -m pip install "gpiod>=2.2,<3"')

        pins = (RF_SPI_MOSI_PIN, RF_SPI_MISO_PIN, RF_SPI_SCK_PIN,
                RF_SPI_CSN_PIN, RF_RECEIVE_PIN)
        if len(set(pins)) != 5 or any(not 0 <= pin <= 27 for pin in pins):
            raise ValueError('RF 핀은 서로 다른 BCM GPIO 0~27 다섯 개여야 함')
        motor_pins = {MOTOR_A_PWMA, MOTOR_A_AIN1, MOTOR_A_AIN2, HALL_A1, HALL_B1,
                      MOTOR_B_PWMB, MOTOR_B_BIN1, MOTOR_B_BIN2, HALL_A2, HALL_B2,
                      MOTOR_STBY}
        if motor_pins.intersection(pins):
            raise ValueError('RF GPIO가 기존 모터/홀센서 GPIO와 겹침')

        self._Value = Value
        self.gpiod = gpiod
        self.chip_path = _find_cc1101_chip(gpiod, pins)
        self.request = gpiod.request_lines(
            self.chip_path, consumer='main-cc1101-rx', event_buffer_size=4096,
            config={
                RF_SPI_CSN_PIN: gpiod.LineSettings(direction=Direction.OUTPUT, output_value=Value.ACTIVE),
                RF_SPI_SCK_PIN: gpiod.LineSettings(direction=Direction.OUTPUT, output_value=Value.INACTIVE),
                RF_SPI_MOSI_PIN: gpiod.LineSettings(direction=Direction.OUTPUT, output_value=Value.INACTIVE),
                RF_SPI_MISO_PIN: gpiod.LineSettings(direction=Direction.INPUT, bias=Bias.DISABLED),
                RF_RECEIVE_PIN: gpiod.LineSettings(direction=Direction.INPUT, bias=Bias.DISABLED),
            })
        try:
            self._reset()
            part = self._read_status(0x30)
            self.version = self._read_status(0x31)
            if part != 0 or self.version in (0, 0xFF):
                raise OSError(f'CC1101 칩 응답 오류: PART=0x{part:02X}, VERSION=0x{self.version:02X}; '
                              'MOSI/MISO/SCK/CSN 및 3.3V 확인')
            self._spi_ready = True
            self._transaction([0x36])  # SIDLE before configuring.

            freq = round(RF_FREQUENCY_HZ * (1 << 16) / RF_CRYSTAL_HZ)
            # 270.8 kHz OOK receive filter; 3.794 kBaud asynchronous slicer.
            # No packet sync, whitening, address check, CRC, or FIFO framing.
            registers = {
                0x02: 0x0D,  # IOCFG0: asynchronous serial data, non-inverted
                0x00: 0x2E, 0x01: 0x2E,  # unused GDO2; GDO1 remains SPI SO under CS
                0x03: 0x47,  # FIFOTHR: ADC retention (TEST2/TEST1 below)
                0x07: 0x00, 0x08: 0x32,  # PKTCTRL1/0: asynchronous, infinite
                0x0A: 0x00,  # CHANNR
                0x0B: 0x06, 0x0C: 0x00,  # FSCTRL1/0: IF 152.34 kHz, zero offset
                0x0D: (freq >> 16) & 255, 0x0E: (freq >> 8) & 255, 0x0F: freq & 255,
                0x10: 0x67, 0x11: 0x32, 0x12: 0x30, 0x13: 0x00, 0x14: 0x00,
                0x16: 0x07, 0x17: 0x00, 0x18: 0x18,  # no RX timeout; auto-cal on IDLE->RX
                0x19: 0x18,  # FOCCFG: FOC_LIMIT=0 required for ASK/OOK
                0x1B: 0x03, 0x1C: 0x00, 0x1D: 0x40,  # AGC, MAGN_TARGET=33 dB
                0x21: 0xB6,  # FREND1: RX front end
                0x2C: 0x81, 0x2D: 0x35, 0x2E: 0x09,  # TEST2/1/0
            }
            for address, value in registers.items():
                self._transaction([address, value])
            for address, expected in registers.items():
                actual = self._transaction([address | 0x80, 0])[1]
                if actual != expected:
                    raise OSError(f'CC1101 레지스터 0x{address:02X} 검증 실패: '
                                  f'0x{actual:02X} != 0x{expected:02X}')

            self._transaction([0x34])  # SRX: calibration, then continuous receive.
            deadline = time.monotonic() + 1.0
            while self._stable_state() != 0x0D:
                if time.monotonic() >= deadline:
                    raise TimeoutError('CC1101 RX 상태 진입 실패: 전원/배선/26MHz 모듈 확인')
                time.sleep(0.005)

            # Reset temporarily outputs a clock on GDO0. Enable edges only after RX.
            self.armed_ns = time.monotonic_ns()
            self.request.reconfigure_lines(config={RF_RECEIVE_PIN: gpiod.LineSettings(
                direction=Direction.INPUT, bias=Bias.DISABLED, edge_detection=Edge.BOTH,
                event_clock=Clock.MONOTONIC)})
        except BaseException:
            self.close()
            raise
        return self

    def close(self):
        request = self.request
        if request is None:
            return
        try:
            if self._spi_ready:
                self._transaction([0x36])  # SIDLE, best effort; never transmit.
        except Exception:
            pass
        finally:
            self.request = None
            self._spi_ready = False
            request.release()  # Only the five RF lines; no global GPIO cleanup.


def rf_receive_loop(check_only=False):
    global rf_running, local_fault
    receiver = _CC1101Receiver()
    started = False
    counts = dict(edges=0, frames=0, project=0, stale=0)
    decoder = _RFProtocol1Decoder()
    last_status = time.monotonic()
    try:
        receiver.open()
        started = True
        log(f'CC1101 수신 시작: {receiver.chip_path}, VERSION=0x{receiver.version:02X}, '
            f'{RF_FREQUENCY_HZ / 1e6:.2f}MHz OOK / protocol 1 / 24bit / GPIO{RF_RECEIVE_PIN}')
        if check_only:
            log('[RF CHECK] 수신만 확인합니다. 명령 실행/모터 초기화/XBee 송신 없음. 종료: Ctrl+C')
        while rf_running:
            if receiver.request.wait_edge_events(timeout=0.2):
                for event in receiver.request.read_edge_events(max_events=256):
                    if not rf_running:
                        break
                    if event.timestamp_ns < receiver.armed_ns:
                        continue
                    counts['edges'] += 1
                    ended_level = (0 if event.event_type == receiver.gpiod.EdgeEvent.Type.RISING_EDGE else 1)
                    result = decoder.feed_edge(event.timestamp_ns, event.line_seqno, ended_level)
                    if result is None:
                        continue
                    code, pulse_us = result
                    counts['frames'] += 1
                    log(f'RF 수신: 0x{code:06X} (proto=1, bits=24, pulse={pulse_us:.0f}us)')
                    if (code >> 16) != RF_HEADER:
                        continue
                    counts['project'] += 1
                    cmd_id, val = (code >> 8) & 255, code & 255
                    if check_only:
                        log(f'[RF CHECK] CMD=0x{cmd_id:02X}, VALUE=0x{val:02X} '
                            f'({CMD_NAMES.get(cmd_id, "알 수 없는 명령")})')
                        continue
                    # Kernel queues preserve timing, but old movement commands must not replay.
                    if (cmd_id != CMD_STOP and time.monotonic_ns() - event.timestamp_ns
                            > RF_MAX_FRAME_AGE_SECONDS * 1e9):
                        counts['stale'] += 1
                        log('RF 지연 프레임 무시 (0.5초 초과)')
                        continue
                    if not rf_should_process(code, cmd_id, val):
                        continue
                    if rf_running:
                        handle_command(cmd_id, val, source='RF')

            if time.monotonic() - last_status >= 5:
                log('[RF] ' + ' '.join(f'{key}={value}' for key, value in counts.items())
                    + f' lost={decoder.lost_events}')
                last_status = time.monotonic()
        return True
    except Exception as exc:
        if started and not check_only:
            local_fault = True
            stop_local(disable=True)
            xbee_fwd(CMD_STOP, 0)
        log(f'CC1101 RF 수신 오류: {exc}')
        if isinstance(exc, ImportError):
            log('실행 중인 Python 환경에 설치: python -m pip install "gpiod>=2.2,<3"')
        return False
    finally:
        try:
            receiver.close()
        except Exception as exc:
            log(f'CC1101 GPIO 정리 오류: {exc}')
        log('CC1101 RF 수신기 정리 완료')


def rf_check_main():
    """Use the existing main environment, but never call main()/handle_command()."""
    global rf_running
    rf_running = True

    def stop_check(sig, frame):
        global rf_running
        rf_running = False

    signal.signal(signal.SIGINT, stop_check)
    signal.signal(signal.SIGTERM, stop_check)
    return 0 if rf_receive_loop(check_only=True) else 1



# ==========================================
# 11. 종료 핸들러
# ==========================================
# signal_handler에서 BLE 광고/GATT 앱을 직접 정리할 수 있도록 전역으로 둔다
# (main()에서 생성 후 global로 채워짐)
ble_app = None

def shutdown():
    global rf_running, stby_pin, rf_thread
    rf_running = False

    stop_local(disable=True)
    xbee_fwd(CMD_STOP, 0)
    # Stop motors first, then let the RF owner release only its GPIO lines.
    if rf_thread is not None and rf_thread is not threading.current_thread():
        rf_thread.join(timeout=1.0)
    save_state()

    if xb_ser:
        try: xb_ser.close()
        except Exception: pass

    # KeyboardInterrupt를 raise해서 bluezero의 Peripheral.publish() 내부
    # try/except KeyboardInterrupt가 정리해주길 기대하는 방식은 신뢰할 수 없다.
    # publish()가 블로킹하는 self.mainloop.run()은 GLib의 순수 C 레벨 루프라서,
    # 여기서 raise한 Python 예외가 그 안까지 안정적으로 전파된다는 보장이 없다
    # (전파 시점이 뒤엉켜서 트레이스백만 찍히고 프로세스는 안 죽는 경우가 있었음).
    # 그래서 예외 전파에 기대지 않고, GLib 자체 API(mainloop.quit())를 시그널
    # 핸들러에서 동기 함수 호출로 직접 불러 광고/GATT 앱을 정리한다.
    #
    # unregister_advertisement()는 "광고"만 멈출 뿐, 이미 맺어진 연결
    # 자체는 안 끊는다. 그래서 이것만으로는 파이를 꺼야만(무선 자체가 죽어야만)
    # 폰이 연결 해제를 감지하는 문제가 있었다. 연결된 기기가 있으면
    # device.Device.disconnect()로 명시적으로 연결도 끊는다.
    if connected_central is not None:
        try:
            connected_central.disconnect()
        except Exception: pass
    if ble_app is not None:
        try:
            ble_app.ad_manager.unregister_advertisement(ble_app.advert)
        except Exception: pass
        try:
            ble_app.mainloop.quit()
        except Exception: pass

    try: log("서버 종료 완료.")
    except Exception: pass


def signal_handler(sig, frame):
    shutdown()
    sys.exit(0)

# ==========================================
# 12. Main 진입점
# ==========================================
def main():
    global stby_pin, preset_char, position_char, schedule_char, install_config_char, ble_app, rf_thread

    signal.signal(signal.SIGINT, signal_handler)
    signal.signal(signal.SIGTERM, signal_handler)

    load_state()
    if not motion_config.ready:
        log('[CONFIG] 실측값 미입력: 표시/STOP만 가능 (' + motion_config.reason + ')')

    from gpiozero import Device
    from gpiozero.pins.lgpio import LGPIOFactory
    Device.pin_factory = LGPIOFactory()

    # RPi5 로컬 모터 초기화
    try:
        # 잘못된 단위/범위는 GPIO를 만들기 전에 거절한다. 두 축의 모델을 먼저
        # 모두 검증하므로 한 축만 유효한 채로 제어 루프가 시작되지 않는다.
        upper_geometry = build_local_geometry(CMD_UPPER)
        frame_geometry = build_local_geometry(CMD_LOWER_F)
        stby_pin = DigitalOutputDevice(MOTOR_STBY, initial_value=False)

        motA = TB6612FNGLinux(MOTOR_A_PWMA, MOTOR_A_AIN1, MOTOR_A_AIN2)
        halA = HallSensorLinux(HALL_A1, HALL_B1, geometry=upper_geometry)
        motor_nodes[CMD_UPPER] = MotorNode(CMD_UPPER, motA, halA, PositionController())

        motB = TB6612FNGLinux(MOTOR_B_PWMB, MOTOR_B_BIN1, MOTOR_B_BIN2)
        halB = HallSensorLinux(HALL_A2, HALL_B2, geometry=frame_geometry)
        motor_nodes[CMD_LOWER_F] = MotorNode(CMD_LOWER_F, motB, halB, PositionController())

        restore_local_positions()
        if '--initialize-home' in sys.argv:
            restored_position_ids.update(motor_nodes)
            save_state()
        elif any(n.reference_valid for n in motor_nodes.values()):
            save_state()  # 최초 업그레이드 때도 이전 설치값을 기록해 다음 편집에 대비한다.
        if all(n.reference_valid for n in motor_nodes.values()): stby_pin.on()
        else: log("로컬 기준 위치 없음: 기계 홈 확인 후 --initialize-home으로 등록하십시오")

        threading.Thread(target=motor_loop, daemon=True).start()
        log("RPi5 로컬 모터 스레드 시작 (CMD: 0x01, 0x02)")
    except Exception as e:
        for node in motor_nodes.values():
            node.mot.stop()
        motor_nodes.clear()
        if stby_pin is not None:
            stby_pin.off()
        log(f"RPi5 모터 초기화 실패: {e}")

    # XBee 초기화 & 스레드 시작
    if LOCAL_ONLY:
        log("[LOCAL_ONLY] 상단·프레임만 시험: 하단 원단 위치 제외, 상단-프레임 간격/본체 바닥 한계 유지")
    else:
        xbee_init()
        threading.Thread(target=xbee_recv_loop, daemon=True).start()
        threading.Thread(target=collision_loop, daemon=True).start()
        request_lower_sync()
        threading.Thread(target=heartbeat_loop, daemon=True).start()

    # BLE Peripheral 설정
    ble_app = None; ble_enabled = False
    try:
        adapter_addr = None
        for attempt in range(5):
            avail = list(adapter.Adapter.available())
            if avail:
                adapter_addr = avail[0].address
                break
            log(f"BLE 어댑터 대기 중... ({attempt + 1}/5)")
            time.sleep(2)

        if not adapter_addr:
            log("사용 가능한 BLE 어댑터를 찾지 못했습니다. BLE 기능 비활성화")
        else:
            log(f"라즈베리파이 BLE 시작 (MAC: {adapter_addr})")
            log("BLE 프로토콜: 2-Byte 바이너리 [CMD_ID, VALUE]")

            ble_app = peripheral.Peripheral(adapter_addr, local_name='IoTSBC', appearance=0)
            ble_app.add_service(srv_id=1, uuid=SERVICE_UUID, primary=True)

            # CMD_CHAR
            ble_app.add_characteristic(
                srv_id=1, chr_id=1, uuid=CMD_CHAR_UUID, value=[], notifying=False,
                flags=['write', 'write-without-response'], write_callback=on_write
            )
            # PRESET_CHAR
            # 프리셋 상태 채널. 파이 → 앱(Read/Notify)은 위치+이름+아이콘 전체를
            # JSON으로 보낸다 -- 앱은 연결 직후 Read로 최신 프리셋을 가져오고,
            # 연결 유지 중에는 Notify로 실시간 갱신을 받는다(리모컨에서 프리셋을
            # 저장해도 앱 화면이 자동으로 갱신됨). 앱 → 파이(Write)는 이름/아이콘
            # 동기화 전용 -- 위치값은 여전히 CMD_CHAR의 CMD_PRESET_SAVE로만
            # 갱신된다(그건 "현재 모터 위치 스냅샷"이라 이 채널로 보낼 값이 없음).
            ble_app.add_characteristic(
                srv_id=1, chr_id=2, uuid=PRESET_CHAR_UUID, value=[], notifying=False,
                flags=['write', 'write-without-response', 'read', 'notify'],
                write_callback=on_preset_write, read_callback=read_presets_callback
            )
            preset_char = ble_app.characteristics[-1]

            # POSITION_CHAR
            # 실시간 위치 채널 (파이 → 앱). 앱은 연결 직후 Read로 현재 실제 위치를
            # 가져오고, 연결 유지 중에는 값이 바뀔 때마다 Notify로 실시간 갱신을 받는다.
            ble_app.add_characteristic(
                srv_id=1, chr_id=3, uuid=POSITION_CHAR_UUID, value=[0] * 3, notifying=False,
                flags=['read', 'notify'], read_callback=read_position_callback
            )
            position_char = ble_app.characteristics[-1]

            # SCHEDULE_CHAR
            # 시간 동기화(Write, 앱 → 파이)는 그대로 -- RTC가 없어 이 신호를
            # 받기 전까지 스케줄은 절대 실행되지 않는다. 스케줄 목록 자체는
            # Read/Notify(파이 → 앱)도 추가했다: 스케줄의 진짜 주체는 파이의
            # state.json이고, 앱은 연결 시점에 이 채널로 최신 목록을 읽어와
            # 자기 로컬 목록을 덮어쓴다. 앱에서 편집한 내용은 기존처럼 Write로
            # 보내면 되고(on_schedule_write), 그러면 다시 Notify로 확인된다.
            ble_app.add_characteristic(
                srv_id=1, chr_id=4, uuid=SCHEDULE_CHAR_UUID, value=[], notifying=False,
                flags=['write', 'write-without-response', 'read', 'notify'],
                write_callback=on_schedule_write, read_callback=read_schedules_callback
            )
            schedule_char = ble_app.characteristics[-1]

            # INSTALL_CONFIG_CHAR
            # 설치값(창문 높이) 조회/변경. 앱이 연결 직후 0x73으로 요청하면 현재
            # 값을 Notify하고, 0x70으로 높이를 받으면 apply_motion_config()로
            # 적용한 뒤 결과를 Notify한다(규격서 3.6절).
            ble_app.add_characteristic(
                srv_id=1, chr_id=5, uuid=INSTALL_CONFIG_CHAR_UUID, value=[], notifying=False,
                flags=['write', 'write-without-response', 'notify'],
                write_callback=on_install_config_write
            )
            install_config_char = ble_app.characteristics[-1]

            ble_app.on_connect = on_connect
            ble_app.on_disconnect = on_disconnect
            ble_enabled = True
    except Exception as e:
        log(f"BLE 초기화 중 오류 발생: {e}. BLE 비활성화")
        ble_enabled = False

    # 스케줄 스레드 시작
    threading.Thread(target=schedule_loop, daemon=True).start()
    log(f"스케줄 스레드 시작 ({len(schedules)}개 로드됨, 앱 BLE 시간 동기화 대기)")

    # RF 수신 스레드 시작
    rf_thread = threading.Thread(target=rf_receive_loop, name="cc1101-rx", daemon=True)
    rf_thread.start()

    log("\n 앱/리모컨 연결 대기 중...")
    log(f"RF433: CC1101 OOK {RF_FREQUENCY_HZ / 1e6:.2f}MHz, "
        f"DATA=GPIO{RF_RECEIVE_PIN}, software SPI, Header=0x{RF_HEADER:02X}")
    log(
        f"XBee: {XBEE_PORT} @ {XBEE_BAUD}bps "
        f"(TX=[F0,CMD,VAL], RX=[E0,SEQ,POS]/[E1,DIR])"
    )

    try:
        if ble_enabled:
            ble_app.publish()
        else:
            while rf_running: time.sleep(1)
    finally:
        shutdown()

if __name__ == '__main__':
    if '--rf-check' in sys.argv:
        sys.exit(rf_check_main())
    main()
