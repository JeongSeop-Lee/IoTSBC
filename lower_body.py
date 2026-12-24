# -*- coding: utf-8 -*-
"""
lower_body_stop_before_reverse.py
============================================================
하단본체 MicroPython 제어 코드
Arduino Nano ESP32 + XBee S2C + TB6612FNG + Hall Encoder

상단 RPi5:
    XBee → [CMD_ID, VALUE]

하단 Nano:
    XBee 수신 → 모터 제어
    XBee 송신 → [0xE0, SEQUENCE, POSITION]

프로토콜
------------------------------------------------------------
CMD_STOP       = 0x00
CMD_LOWER_B    = 0x03
CMD_DIR_LOWER  = 0x31
CMD_ALL        = 0x04
CMD_DIR_ALL    = 0x41

방향
    0x00 = STOP
    0x01 = UP
    0x02 = DOWN

짧은 누름 토글
    0x03 = UP TOGGLE
    0x04 = DOWN TOGGLE

상태 보고
    [0xE0, SEQUENCE, POSITION]

핵심 변경
------------------------------------------------------------
1. RPi의 짧은 누름 토글 명령 0x03 / 0x04 지원
2. 같은 방향 토글 → 현재 위치에서 STOP
3. 반대 방향 토글 → 현재 위치 스냅샷 후 즉시 반대 방향 시작
4. 길게 누르기에서 오는 기존 0x01 / 0x02 / 0x00 유지
5. 목표 위치 제어는 실제 Hall 위치를 기준으로 수행
6. 목표와 현재 위치가 같으면 즉시 정지
7. 위치 제어는 목표 방향으로 설정된 최대 PWM 사용
8. 기존 3-byte/C2 명령과 E0/E1/E2 상태 유지
9. main_astra.py의 C1/CRC16 기준 위치 동기화와 D1 안전 상한 지원
10. Pi/Nano에 같은 motion_config.json 및 motion_safety.py 필요
"""

from machine import UART, Pin, PWM
import time, os, math, json
from motion_safety import (AxisGeometry, MotionConfig, load_motion_config, pack_sync, unpack_sync,
                           geom_id, valid_state, newer, SYNC_CMD, MAX_SYNC_PAYLOAD)

try:
    _source_path = __file__.replace(chr(92), '/')
    CONFIG_PATH = (_source_path.rsplit('/', 1)[0] + '/motion_config.json'
                   if '/' in _source_path else 'motion_config.json')
except NameError:
    CONFIG_PATH = 'motion_config.json'

CMD_COLLISION_LIMIT = 0xD1
# 위치 오차 보정용 수동 이동 (Pi → Nano). VALUE: 0=정지 1=UP 2=DOWN.
# Pi가 누르는 동안 반복 전송하며, 끊기면 아래 데드맨으로 스스로 멈춘다.
CMD_CALIB_JOG = 0xD2
CALIBRATION_HOLD_TIMEOUT_MS = 600
# 보정 이동 중 이 시간 동안 Hall 펄스가 안 바뀌면 끝에 닿은 것으로 보고 정지(실기 조정 필요).
CALIBRATION_STALL_MS = 300
COLLISION_ACK_HEADER = 0xE4
SYNC_REPORT_MS = 500

# ============================================================
# 1. GPIO
# ============================================================

# XBee UART1
XBEE_TX_PIN = 9
XBEE_RX_PIN = 10
XBEE_BAUD = 9600

# TB6612FNG
MOTOR_C_PWMA = 5
MOTOR_C_AIN1 = 7
MOTOR_C_AIN2 = 6
MOTOR_STBY = 8

# Hall encoder
HALL_A3 = 17
HALL_B3 = 18

# Built-in LED
LED_PIN = 48

MOTOR_PWM_FREQ = 1000

# ============================================================
# 2. Command
# ============================================================

CMD_STOP = 0x00
CMD_LOWER_B = 0x03

CMD_DIR_LOWER = 0x31

CMD_ALL = 0x04
CMD_DIR_ALL = 0x41

DIR_STOP = 0x00
DIR_UP = 0x01
DIR_DOWN = 0x02

# RPi short-press toggle values
DIR_TOGGLE_UP = 0x03
DIR_TOGGLE_DOWN = 0x04

STATUS_REPORT_HEADER = 0xE0
DIR_STATUS_HEADER = 0xE1  # 현재 명령 방향 보고
MOTION_STATUS_HEADER = 0xE2
RF_HEADER = 0xF0
CMD_HEARTBEAT = 0xC0
CMD_TRACKED = 0xC2

ST_IDLE = 0; ST_MOVING = 1; ST_ARRIVED = 2; ST_STOPPED = 3; ST_FAULT = 4
WATCHDOG_MS = 5000
RX_TIMEOUT_MS = 500

# ============================================================
# 3. Motor settings
# ============================================================

MOTOR_MIN_DUTY = 200
MOTOR_MAX_DUTY = 1023

# 목표 오차
POSITION_DEADBAND = 0

# 보정 조그 전용 저속 PWM
CALIBRATION_MOTOR_DUTY = 500

# 정지 상태에서 이 범위(%) 안의 같은 목표가 다시 오면 위치 제어를 새로 시작하지 않는다.
# 명령은 1% 단위라 절반 이내면 이미 그 위치다. 재시작 시 관성 오차 보정으로 움찔거리는 것을 막는다.
IDLE_TARGET_TOLERANCE = 0.5

# 상태 보고
STATUS_REPORT_MS = 500

# 제어 루프
MAIN_LOOP_MS = 10

# 역전 전 모터 출력이 실제로 가라앉을 시간. 이 동안에는 기존 hall.dir을
# 유지해 관성으로 발생한 잔여 펄스가 반대 부호로 계산되지 않게 한다.
REVERSAL_SETTLE_MS = 80

# 실제 전체 스트로크 펄스
# 반드시 실제 모터/기어비에 맞게 조정
HALL_TOTAL_PULSES = 10000

# ============================================================
# 4. Motor Driver
# ============================================================

class MotorDriver:
    def __init__(self):
        self.motion_guard = None
        self.ain1 = Pin(
            MOTOR_C_AIN1,
            Pin.OUT,
            value=0
        )

        self.ain2 = Pin(
            MOTOR_C_AIN2,
            Pin.OUT,
            value=0
        )

        self.pwm = PWM(
            Pin(MOTOR_C_PWMA),
            freq=MOTOR_PWM_FREQ,
            duty=0
        )

        self.stby = Pin(
            MOTOR_STBY,
            Pin.OUT,
            value=1
        )

        print("[MOTOR] TB6612FNG initialized")

    def forward(self, duty):
        """
        현재 프로젝트 기준:
            forward = DOWN
            encoder count 증가
        """
        duty = min(
            max(int(duty), 0),
            MOTOR_MAX_DUTY
        )

        if duty and self.motion_guard is not None and not self.motion_guard(1):
            self.stop()
            return
        self.ain1.value(1)
        self.ain2.value(0)
        self.pwm.duty(duty)

    def backward(self, duty):
        """
        현재 프로젝트 기준:
            backward = UP
            encoder count 감소
        """
        duty = min(
            max(int(duty), 0),
            MOTOR_MAX_DUTY
        )

        if duty and self.motion_guard is not None and not self.motion_guard(-1):
            self.stop()
            return
        self.ain1.value(0)
        self.ain2.value(1)
        self.pwm.duty(duty)

    def stop(self):
        self.ain1.value(0)
        self.ain2.value(0)
        self.pwm.duty(0)

    def standby(self, enable=True):
        self.stby.value(
            0 if enable else 1
        )

# ============================================================
# 5. Hall Encoder
# ============================================================

class HallSensor:
    """
    A 채널 상승 에지에서 현재 direction을 기준으로
    pulse_count를 증감한다.

    프로젝트의 기존 방향 정의:
        dir = +1 → DOWN
        dir = -1 → UP
    """

    def __init__(
        self,
        total_pulses=HALL_TOTAL_PULSES,
        geometry=None
    ):
        self.pin_a = Pin(
            HALL_A3,
            Pin.IN,
            Pin.PULL_UP
        )

        self.pin_b = Pin(
            HALL_B3,
            Pin.IN,
            Pin.PULL_UP
        )

        self.pulse_count = 0
        self.geometry = geometry if geometry is not None else AxisGeometry(total_pulses)
        self.total_pulses = self.geometry.total_pulses

        # +1 = DOWN
        # -1 = UP
        self.dir = 1

        self.pin_a.irq(
            trigger=Pin.IRQ_RISING,
            handler=self._isr
        )

        print(
            "[HALL] Encoder initialized "
            f"(A={HALL_A3}, B={HALL_B3}, "
            f"total={total_pulses})"
        )

    def _isr(self, pin):
        direction = self.dir

        if direction == 1:
            self.pulse_count += 1

        elif direction == -1:
            self.pulse_count -= 1

    @property
    def precise_position(self):
        return self.geometry.count_to_percent(self.pulse_count)

    @property
    def position(self):
        # 기존 E0/E2와 표시용 정수 %. C1에는 아래 원본 카운트로 계산한 정밀 %를 보낸다.
        return max(0, min(100, int(self.precise_position + 1e-5)))

    @position.setter
    def position(self, pct):
        self.pulse_count = self.geometry.percent_to_count(max(0, min(100, int(pct))))

# ============================================================
# 6. XBee
# ============================================================

class XBeeComm:

    VALID_CMDS = {
        CMD_STOP,
        CMD_LOWER_B,
        CMD_DIR_LOWER,
        CMD_ALL,
        CMD_DIR_ALL,
        CMD_HEARTBEAT,
    }

    def __init__(self):
        self._reported_direction = None
        self._status_sequence = 0
        self._rx = bytearray(); self._rx_ms = time.ticks_ms()

        self.uart = UART(
            1,
            baudrate=XBEE_BAUD,
            tx=Pin(XBEE_TX_PIN),
            rx=Pin(XBEE_RX_PIN),
            txbuf=1024,
            rxbuf=2048,
            timeout=0
        )

        while self.uart.any():
            self.uart.read(1)

        print(
            "[XBEE] UART1 initialized "
            f"(TX={XBEE_TX_PIN}, "
            f"RX={XBEE_RX_PIN}, "
            f"{XBEE_BAUD}bps)"
        )

    def receive(self):
        now = time.ticks_ms()
        if self._rx and time.ticks_diff(now, self._rx_ms) >= RX_TIMEOUT_MS:
            self._rx = bytearray()
        if self.uart.any():
            data = self.uart.read()
            if data: self._rx.extend(data); self._rx_ms = now
        while self._rx:
            if self._rx[0] != RF_HEADER:
                # MicroPython 1.29에서는 bytearray 항목 삭제(del)가
                # 지원되지 않는 환경이 있으므로 슬라이스로 버퍼를 재구성한다.
                self._rx = self._rx[1:]
                continue
            if len(self._rx) < 2: break
            if self._rx[1] == SYNC_CMD:
                message, consumed = unpack_sync(self._rx, down=True)
                if not consumed:
                    break
                if message is None and consumed == 1 and len(self._rx) >= 4:
                    size = int.from_bytes(self._rx[2:4], 'little')
                    if size <= MAX_SYNC_PAYLOAD and len(self._rx) >= size + 6:
                        # CRC가 틀린 JSON 안의 바이트를 구동 명령으로 다시 해석하지 않는다.
                        consumed = size + 6
                self._rx = self._rx[consumed:]
                if message is not None:
                    return SYNC_CMD, message, None
                continue
            tracked = self._rx[1] == CMD_TRACKED
            size = 8 if tracked else 3
            if len(self._rx) < size: break
            if tracked:
                token = int.from_bytes(self._rx[2:6], 'little')
                cmd, val = self._rx[6], self._rx[7]
            else:
                token = None; cmd, val = self._rx[1], self._rx[2]
            if not self.valid(cmd, val) or (tracked and cmd == CMD_HEARTBEAT):
                # 잘못된 프레임의 첫 바이트만 버리고 다시 헤더를 탐색한다.
                self._rx = self._rx[1:]
                continue

            # 처리 완료된 프레임을 제거한다.
            # del self._rx[:size]는 일부 MicroPython의 bytearray에서
            # TypeError를 발생시키므로 새 슬라이스로 교체한다.
            self._rx = self._rx[size:]
            return cmd, val, token
        return None

    @staticmethod
    def valid(cmd, val):
        if type(cmd) is not int or type(val) is not int: return False
        if cmd in (CMD_STOP, CMD_HEARTBEAT): return val == 0
        if cmd == CMD_COLLISION_LIMIT: return 0 <= val <= 100
        if cmd == CMD_CALIB_JOG: return 0 <= val <= 2
        if cmd in (CMD_LOWER_B, CMD_ALL): return 0 <= val <= 100
        if cmd in (CMD_DIR_LOWER, CMD_DIR_ALL): return 0 <= val <= 4
        return False

    def write(self, frame):
        if self.uart.write(frame) != len(frame):
            raise OSError('incomplete UART write')

    def send_sync(self, message):
        self.write(pack_sync(message))

    def send_motion(self, token, state, pos, tgt):
        frame = bytes([MOTION_STATUS_HEADER]) + int(token).to_bytes(4, 'little')
        self.write(frame + bytes([state, max(0, min(100, int(pos))), max(0, min(100, int(tgt)))]))

    def send_status(self, position):
        position = max(
            0,
            min(100, int(position))
        )

        sequence = self._status_sequence
        self._status_sequence = (
            self._status_sequence + 1
        ) & 0xFF

        self.write(
            bytes([
                STATUS_REPORT_HEADER,
                sequence,
                position
            ])
        )

    def send_direction(self, direction, force=False):
        direction = int(direction)

        if direction not in (
            DIR_STOP,
            DIR_UP,
            DIR_DOWN
        ):
            return

        if (
            not force
            and
            self._reported_direction == direction
        ):
            return

        self._reported_direction = direction

        self.write(
            bytes([
                DIR_STATUS_HEADER,
                direction
            ])
        )

        print(
            f"[STATUS] 방향 보고: {direction}"
        )

# ============================================================
# 7. Controller
# ============================================================

class _MotionController:

    MODE_IDLE = 0
    MODE_POSITION = 1
    MODE_DIRECTION = 2
    MODE_E_STOP = 3
    MODE_CALIB = 4  # 위치 오차 보정용 수동 이동

    def __init__(self, geometry=None):

        print("=" * 56)
        print("  Lower Body Controller")
        print("  Arduino Nano ESP32 + MicroPython")
        print("=" * 56)

        self.motor = MotorDriver()
        self.hall = HallSensor(geometry=geometry)
        self.xbee = XBeeComm()

        self.led = Pin(
            LED_PIN,
            Pin.OUT,
            value=0
        )

        # 상태
        self.mode = self.MODE_IDLE

        # 위치 제어 목표
        self.target_position = 0

        # 수동 방향
        self.direction = DIR_STOP

        # 긴급 정지
        self.emergency = False

        # 타이밍
        now = time.ticks_ms()

        self.last_status_ms = now
        self.last_led_ms = now
        self.last_rx_ms = now
        self.token = 0; self.req_tgt = 0; self.rpt_state = ST_IDLE
        self._rpt = None; self._wd_fault = False

        print(
            f"[CTRL] Current position: "
            f"{self.hall.position}%"
        )

        # RPi가 Nano 재부팅과 sequence 재시작을 즉시 동기화할 수 있게 한다.
        self.xbee.send_direction(DIR_STOP, force=True)
        self.xbee.send_status(self.hall.position)
        self._report_motion(force=True)

        print("[CTRL] Waiting for command")

    # ========================================================
    # Command handling
    # ========================================================

    def handle_command(self, cmd, val, token=None):
        if not self.xbee.valid(cmd, val): return
        self.last_rx_ms = time.ticks_ms()
        if cmd == CMD_HEARTBEAT: return
        if token is not None: self.token = token
        self._wd_fault = False
        stop = cmd == CMD_STOP or (cmd in (CMD_DIR_LOWER, CMD_DIR_ALL) and (
            val == DIR_STOP or (val == DIR_TOGGLE_UP and self.direction == DIR_UP)
            or (val == DIR_TOGGLE_DOWN and self.direction == DIR_DOWN)))
        self._handle_command(cmd, val)
        if cmd in (CMD_LOWER_B, CMD_ALL): self.req_tgt = self.target_position
        elif cmd in (CMD_DIR_LOWER, CMD_DIR_ALL):
            self.req_tgt = 0 if val in (DIR_UP, DIR_TOGGLE_UP) else 100
        if stop:
            self.req_tgt = self.hall.position; self.rpt_state = ST_STOPPED
        elif self.mode in (self.MODE_POSITION, self.MODE_DIRECTION): self.rpt_state = ST_MOVING
        elif cmd in (CMD_LOWER_B, CMD_ALL, CMD_DIR_LOWER, CMD_DIR_ALL):
            self.rpt_state = ST_ARRIVED if self.hall.position == self.req_tgt else ST_STOPPED
        self._report_motion(force=True)

    def _handle_command(self, cmd, val):

        print(
            f"[CMD] "
            f"[0x{cmd:02X}, 0x{val:02X}]"
        )

        # ----------------------------------------------------
        # Emergency Stop
        # ----------------------------------------------------

        if cmd == CMD_STOP:
            self._emergency_stop()
            return

        # ----------------------------------------------------
        # Position command
        # ----------------------------------------------------

        if cmd == CMD_LOWER_B:

            target = max(
                0,
                min(100, int(val))
            )

            # 같은 목표를 반복 수신해도
            # 현재 제어 상태를 불필요하게 초기화하지 않는다.
            if (
                self.mode == self.MODE_POSITION
                and
                self.target_position == target
            ):
                return

            self.target_position = target
            self.direction = DIR_STOP
            self.emergency = False
            self.mode = self.MODE_POSITION

            print(
                f"[POS] Target = {target}%"
            )

            return

        # ----------------------------------------------------
        # ALL position
        # ----------------------------------------------------

        if cmd == CMD_ALL:

            target = max(
                0,
                min(100, int(val))
            )

            if (
                self.mode == self.MODE_POSITION
                and
                self.target_position == target
            ):
                return

            self.target_position = target
            self.direction = DIR_STOP
            self.emergency = False
            self.mode = self.MODE_POSITION

            print(
                f"[ALL] Target = {target}%"
            )

            return

        # ----------------------------------------------------
        # Individual direction
        # ----------------------------------------------------

        if cmd == CMD_DIR_LOWER:

            # -----------------------------------------------
            # Short press toggle
            # -----------------------------------------------

            if val in (
                DIR_TOGGLE_UP,
                DIR_TOGGLE_DOWN
            ):

                requested = (
                    DIR_UP
                    if val == DIR_TOGGLE_UP
                    else DIR_DOWN
                )

                self._handle_toggle(
                    requested
                )

                return

            # -----------------------------------------------
            # Existing long-press direction command
            # -----------------------------------------------

            if val == DIR_UP:

                self.emergency = False
                self.hall.dir = -1
                self.direction = DIR_UP
                self.xbee.send_direction(DIR_UP)
                self.mode = self.MODE_DIRECTION

                print("[DIR] UP")

            elif val == DIR_DOWN:

                if self.hall.position >= 100:
                    print(
                        "[LIMIT] Downward travel endpoint reached"
                    )

                    self.motor.stop()
                    current_position = self.hall.position
                    self.target_position = current_position
                    self.direction = DIR_STOP
                    self.mode = self.MODE_IDLE

                    self.xbee.send_direction(DIR_STOP, force=True)
                    self.xbee.send_status(
                        current_position
                    )

                    return

                self.emergency = False
                self.hall.dir = 1
                self.direction = DIR_DOWN
                self.xbee.send_direction(DIR_DOWN)
                self.mode = self.MODE_DIRECTION

                print("[DIR] DOWN")

            elif val == DIR_STOP:

                self.motor.stop()
                current_position = self.hall.position
                self.target_position = current_position
                self.direction = DIR_STOP
                self.xbee.send_direction(DIR_STOP, force=True)
                self.mode = self.MODE_IDLE

                print("[DIR] STOP")

                self.xbee.send_status(
                    current_position
                )

            return

        # ----------------------------------------------------
        # ALL direction
        # ----------------------------------------------------

        if cmd == CMD_DIR_ALL:

            # Short press toggle
            if val in (
                DIR_TOGGLE_UP,
                DIR_TOGGLE_DOWN
            ):

                requested = (
                    DIR_UP
                    if val == DIR_TOGGLE_UP
                    else DIR_DOWN
                )

                self._handle_toggle(
                    requested
                )

                return

            # Existing long press
            if val == DIR_UP:

                self.emergency = False
                self.hall.dir = -1
                self.direction = DIR_UP
                self.xbee.send_direction(DIR_UP)
                self.mode = self.MODE_DIRECTION

                print("[ALL DIR] UP")

            elif val == DIR_DOWN:

                if self.hall.position >= 100:
                    print(
                        "[LIMIT] Downward travel endpoint reached"
                    )

                    self.motor.stop()
                    current_position = self.hall.position
                    self.target_position = current_position
                    self.direction = DIR_STOP
                    self.mode = self.MODE_IDLE

                    self.xbee.send_direction(DIR_STOP, force=True)
                    self.xbee.send_status(
                        current_position
                    )

                    return

                self.emergency = False
                self.hall.dir = 1
                self.direction = DIR_DOWN
                self.xbee.send_direction(DIR_DOWN)
                self.mode = self.MODE_DIRECTION

                print("[ALL DIR] DOWN")

            elif val == DIR_STOP:

                self.motor.stop()
                current_position = self.hall.position
                self.target_position = current_position
                self.direction = DIR_STOP
                self.xbee.send_direction(DIR_STOP, force=True)
                self.mode = self.MODE_IDLE

                print("[ALL DIR] STOP")

                self.xbee.send_status(
                    current_position
                )

            return

        print(
            f"[CMD] Unknown command: "
            f"0x{cmd:02X}"
        )

    # ========================================================
    # Toggle control
    # ========================================================

    def _handle_toggle(self, requested):
        """
        짧은 누름 토글.

        target_position/current_position으로 현재 방향을 추정하지 않는다.
        현재 명령 방향인 self.direction만 토글의 기준으로 사용한다.

        STOP + UP     -> UP
        STOP + DOWN   -> DOWN
        UP + UP       -> STOP
        DOWN + DOWN   -> STOP
        UP + DOWN     -> DOWN
        DOWN + UP     -> UP
        """

        current = self.direction

        print(
            f"[TOGGLE] current={self._dir_name(current)}, "
            f"requested={self._dir_name(requested)}"
        )

        # 같은 방향 버튼을 다시 누르면 현재 위치에서 정지한다.
        if current == requested:
            self.motor.stop()

            current_position = self.hall.position
            self.target_position = current_position
            self.direction = DIR_STOP
            self.mode = self.MODE_IDLE

            # RPi는 E1 STOP을 받은 뒤 이어지는 E0를 정지 위치로 확정한다.
            self.xbee.send_direction(DIR_STOP, force=True)
            self.xbee.send_status(current_position)

            print(
                f"[TOGGLE] Same direction -> STOP "
                f"@ {current_position}%"
            )
            return

        # 이동 중 반대 방향 버튼이면 출력을 먼저 끊고 현재 위치를 스냅샷한 뒤,
        # Hall 증감 방향과 명령 방향을 함께 바꾼다. 실제 반대 방향 구동은
        # 다음 update에서 시작되므로 이전 방향 출력과 겹치지 않는다.
        if current != DIR_STOP:
            self.motor.stop()

            # Hall ISR은 계속 동작한다. 잠깐 기존 hall.dir을 유지하면 모터 관성으로
            # 생기는 잔여 펄스가 실제 이동 방향대로 반영된 뒤 방향을 전환할 수 있다.
            time.sleep_ms(REVERSAL_SETTLE_MS)

            transition_position = self.hall.position
            self.target_position = transition_position

            if requested == DIR_UP and transition_position <= 0:
                self.direction = DIR_STOP
                self.mode = self.MODE_IDLE
                self.xbee.send_direction(DIR_STOP, force=True)
                self.xbee.send_status(transition_position)
                print("[TOGGLE] REVERSE blocked: already at 0%")
                return

            if (
                requested == DIR_DOWN
                and transition_position >= 100
            ):
                self.direction = DIR_STOP
                self.mode = self.MODE_IDLE
                self.xbee.send_direction(DIR_STOP, force=True)
                self.xbee.send_status(transition_position)
                print("[TOGGLE] REVERSE blocked: already at 100%")
                return

            self.hall.dir = -1 if requested == DIR_UP else 1
            self.direction = requested
            self.mode = self.MODE_DIRECTION
            self.emergency = False

            self.xbee.send_direction(requested, force=True)
            self.xbee.send_status(transition_position)

            print(
                f"[TOGGLE] REVERSE "
                f"{self._dir_name(current)} -> "
                f"{self._dir_name(requested)} "
                f"@ {transition_position}%"
            )
            return

        if requested == DIR_UP:
            if self.hall.position <= 0:
                self.motor.stop()
                self.target_position = 0
                self.direction = DIR_STOP
                self.mode = self.MODE_IDLE

                self.xbee.send_direction(DIR_STOP, force=True)
                self.xbee.send_status(0)

                print("[TOGGLE] UP blocked: already at 0%")
                return

            self.emergency = False
            self.target_position = self.hall.position
            # 다음 update에서 모터가 구동되기 전에 Hall 증감 방향을 확정한다.
            self.hall.dir = -1
            self.direction = DIR_UP
            self.mode = self.MODE_DIRECTION

            self.xbee.send_direction(DIR_UP, force=True)
            print("[TOGGLE] STOP -> UP")
            return

        if requested == DIR_DOWN:
            if self.hall.position >= 100:
                self.motor.stop()
                current_position = self.hall.position
                self.target_position = current_position
                self.direction = DIR_STOP
                self.mode = self.MODE_IDLE

                self.xbee.send_direction(DIR_STOP, force=True)
                self.xbee.send_status(current_position)

                print("[TOGGLE] DOWN blocked: already at 100%")
                return

            self.emergency = False
            self.target_position = self.hall.position
            # 다음 update에서 모터가 구동되기 전에 Hall 증감 방향을 확정한다.
            self.hall.dir = 1
            self.direction = DIR_DOWN
            self.mode = self.MODE_DIRECTION

            self.xbee.send_direction(DIR_DOWN, force=True)
            print("[TOGGLE] STOP -> DOWN")
            return

    @staticmethod
    def _dir_name(direction):
        if direction == DIR_UP:
            return "UP"
        if direction == DIR_DOWN:
            return "DOWN"
        return "STOP"

    # ========================================================
    # Motion tracking report
    # ========================================================

    def _report_motion(self, force=False):
        """
        RPi에 tracked command의 현재 실행 상태를 보고한다.

        패킷 형식:
            [0xE2, TOKEN(4B little-endian), STATE, POSITION, TARGET]

        같은 내용은 반복 전송하지 않으며, force=True이면 강제로 전송한다.
        """

        position = max(
            0,
            min(100, int(self.hall.position))
        )

        target = max(
            0,
            min(100, int(self.req_tgt))
        )

        state = int(self.rpt_state)
        token = int(self.token)

        report = (
            token,
            state,
            position,
            target
        )

        if (
            not force
            and self._rpt == report
        ):
            return

        self._rpt = report

        self.xbee.send_motion(
            token,
            state,
            position,
            target
        )

    # ========================================================
    # Emergency stop
    # ========================================================

    def _emergency_stop(self):

        self.motor.stop()

        current_position = self.hall.position
        self.target_position = current_position
        self.direction = DIR_STOP
        self.mode = self.MODE_E_STOP
        self.emergency = True

        print("[E-STOP] Motor stopped")

        self.xbee.send_direction(DIR_STOP, force=True)
        self.xbee.send_status(current_position)

        self.req_tgt = current_position
        self.rpt_state = ST_STOPPED
        self._report_motion(force=True)

    # ========================================================
    # Update loop
    # ========================================================

    def update(self):

        # ----------------------------------------------------
        # Position mode
        # ----------------------------------------------------

        if self.mode == self.MODE_POSITION:
            self._run_position_control()

        # ----------------------------------------------------
        # Direction mode
        # ----------------------------------------------------

        elif self.mode == self.MODE_DIRECTION:
            self._run_direction_control()

        # ----------------------------------------------------
        # Receive command
        # ----------------------------------------------------

        cmd_data = self.xbee.receive()

        if cmd_data is not None:

            self.handle_command(
                cmd_data[0],
                cmd_data[1],
                cmd_data[2]
            )

        # ----------------------------------------------------
        # Periodic status
        # ----------------------------------------------------

        now = time.ticks_ms()

        if (
            time.ticks_diff(
                now,
                self.last_status_ms
            )
            >= STATUS_REPORT_MS
        ):

            self.last_status_ms = now

            self.xbee.send_status(
                self.hall.position
            )

            # tracked command 상태(E2)도 변화가 있을 때 함께 보고한다.
            self._report_motion()

        # ----------------------------------------------------
        # LED
        # ----------------------------------------------------

        self._update_led(now)

    # ========================================================
    # Position control
    # ========================================================

    def _run_position_control(self):

        current = self.hall.position

        target = self.target_position

        error = target - current

        # 정확히 목표 위치
        if abs(error) <= POSITION_DEADBAND:

            self.motor.stop()

            self.direction = DIR_STOP
            self.xbee.send_direction(DIR_STOP)
            self.mode = self.MODE_IDLE

            print(
                f"[POS] Reached "
                f"{current}%"
            )

            self.xbee.send_status(
                current
            )

            self.req_tgt = current
            self.rpt_state = ST_ARRIVED
            self._report_motion(force=True)

            return

        # DOWN
        if error > 0:

            self.hall.dir = 1
            self.direction = DIR_DOWN
            self.xbee.send_direction(DIR_DOWN)

            self.motor.forward(MOTOR_MAX_DUTY)

        # UP
        else:

            if current <= 0:

                self.motor.stop()

                self.target_position = 0
                self.direction = DIR_STOP
                self.mode = self.MODE_IDLE

                print(
                    "[POS] Upper limit reached"
                )

                self.xbee.send_direction(DIR_STOP, force=True)
                self.xbee.send_status(0)

                self.req_tgt = 0
                self.rpt_state = ST_ARRIVED
                self._report_motion(force=True)

                return

            self.hall.dir = -1
            self.direction = DIR_UP
            self.xbee.send_direction(DIR_UP)

            self.motor.backward(MOTOR_MAX_DUTY)

    # ========================================================
    # Manual direction
    # ========================================================

    def _run_direction_control(self):

        # UP
        if self.direction == DIR_UP:

            if self.hall.position <= 0:

                self.motor.stop()

                self.target_position = 0
                self.direction = DIR_STOP
                self.mode = self.MODE_IDLE

                print(
                    "[DIR] Upper limit reached"
                )

                self.xbee.send_direction(DIR_STOP, force=True)
                self.xbee.send_status(0)

                self.req_tgt = 0
                self.rpt_state = ST_ARRIVED
                self._report_motion(force=True)

                return

            self.hall.dir = -1

            self.motor.backward(
                MOTOR_MAX_DUTY
            )

            return

        # DOWN
        if self.direction == DIR_DOWN:

            if self.hall.position >= 100:

                self.motor.stop()

                self.target_position = 100
                self.direction = DIR_STOP
                self.mode = self.MODE_IDLE

                print(
                    "[DIR] Lower limit reached"
                )

                self.xbee.send_direction(DIR_STOP, force=True)
                self.xbee.send_status(100)

                self.req_tgt = 100
                self.rpt_state = ST_ARRIVED
                self._report_motion(force=True)

                return

            self.hall.dir = 1

            self.motor.forward(
                MOTOR_MAX_DUTY
            )

            return

        self.motor.stop()

    # ========================================================
    # LED
    # ========================================================

    def _update_led(self, now):

        if self.mode == self.MODE_IDLE:
            interval = 1000

        elif self.mode == self.MODE_POSITION:
            interval = 200

        elif self.mode == self.MODE_DIRECTION:
            self.led.value(1)
            return

        elif self.mode == self.MODE_E_STOP:
            interval = 100

        else:
            interval = 1000

        if (
            time.ticks_diff(
                now,
                self.last_led_ms
            )
            >= interval
        ):

            self.last_led_ms = now

            self.led.value(
                1 - self.led.value()
            )

    # ========================================================
    # Calibration
    # ========================================================

    def calibrate(self, timeout_s=30):

        print(
            "[CAL] Start calibration"
        )

        # ----------------------------------------------------
        # 1. UP to 0%
        # ----------------------------------------------------

        print(
            "[CAL] Moving UP..."
        )

        self.mode = self.MODE_DIRECTION
        self.direction = DIR_UP

        self.hall.pulse_count = 0
        self.hall.dir = -1

        self.motor.backward(
            MOTOR_MAX_DUTY
        )

        start = time.ticks_ms()
        last_pulse = start
        previous_count = (
            self.hall.pulse_count
        )

        while (
            time.ticks_diff(
                time.ticks_ms(),
                start
            )
            < timeout_s * 1000
        ):

            current_count = (
                self.hall.pulse_count
            )

            if current_count != previous_count:

                previous_count = current_count
                last_pulse = time.ticks_ms()

            if (
                time.ticks_diff(
                    time.ticks_ms(),
                    last_pulse
                )
                > 2000
            ):
                break

            time.sleep_ms(1)

        self.motor.stop()

        time.sleep_ms(500)

        # ----------------------------------------------------
        # 2. DOWN and count pulses
        # ----------------------------------------------------

        print(
            "[CAL] Moving DOWN..."
        )

        self.hall.pulse_count = 0
        self.hall.dir = 1

        self.motor.forward(
            MOTOR_MAX_DUTY
        )

        start = time.ticks_ms()
        last_pulse = start
        previous_count = (
            self.hall.pulse_count
        )

        while (
            time.ticks_diff(
                time.ticks_ms(),
                start
            )
            < timeout_s * 1000
        ):

            current_count = (
                self.hall.pulse_count
            )

            if current_count != previous_count:

                previous_count = current_count
                last_pulse = time.ticks_ms()

            if (
                time.ticks_diff(
                    time.ticks_ms(),
                    last_pulse
                )
                > 2000
            ):
                break

            time.sleep_ms(1)

        self.motor.stop()

        pulse_count = (
            self.hall.pulse_count
        )

        print(
            f"[CAL] Pulse count = "
            f"{pulse_count}"
        )

        if pulse_count <= 0:

            print(
                "[CAL] FAILED"
            )

            self.mode = self.MODE_IDLE
            self.direction = DIR_STOP

            return -1

        self.hall.total_pulses = (
            pulse_count
        )

        self.hall.position = 100

        self.mode = self.MODE_IDLE
        self.direction = DIR_STOP

        print(
            "[CAL] Complete"
        )

        return pulse_count

# ============================================================
# 8. Main
# ============================================================


class LowerBodyController(_MotionController):
    """기존 모터/명령 동작에 main_astra의 C1 상태 동기화와 D1 안전 상한을 결합한다."""

    def __init__(self):
        # 설정을 먼저 읽는다. 파일 누락/오류로 부팅에 실패해도 모터를 켜지 않는다.
        try:
            self.config = load_motion_config(CONFIG_PATH)
        except (OSError, ValueError):
            # 설치값의 주체는 Pi다. Nano의 JSON이 없어도 정지 상태로 수신 대기한다.
            self.config = MotionConfig({key: None for key in MotionConfig.KEYS})
        self.geometry = self.config.axis(HALL_TOTAL_PULSES)
        super().__init__(self.geometry)
        self.geom = geom_id(self.geometry)
        self.boot_id = int.from_bytes(os.urandom(4), 'little')
        self.session = self.generation = None
        self._retired_sessions = []
        self.synced = self.reference_valid = False
        self.collision_limit = None
        self.fault = ''
        self.last_apply_data = None
        self._state_seq = self._report_seq = 0
        self._prev_count = self._prev_target = None
        self._tracked_cache = []
        self._last_token = None
        self.last_sync_ms = time.ticks_ms()
        self._calib_deadline_ms = self._calib_change_ms = time.ticks_ms()
        self._calib_count = None
        self.motor.motion_guard = self._allow_output
        self._send_hello()
        if not self.config.ready:
            print('[CONFIG] 구동 차단. JSON 미입력:', self.config.reason)

    def _apply_main_config(self, values):
        config = MotionConfig(values)
        if not config.ready: raise ValueError('main_config_incomplete')
        if config.config_id == self.config.config_id: return
        geometry = config.axis(HALL_TOTAL_PULSES)
        self.motor.stop()
        self.synced = False
        self.mode, self.direction, self.emergency = self.MODE_IDLE, DIR_STOP, False
        temporary = CONFIG_PATH + '.tmp'
        with open(temporary, 'wb') as stream:
            stream.write(json.dumps({key: getattr(config, key) for key in config.KEYS}).encode('utf-8'))
        getattr(os, 'replace', os.rename)(temporary, CONFIG_PATH)
        self.config, self.geometry = config, geometry
        self.hall.geometry = geometry
        self.hall.total_pulses = geometry.total_pulses
        # 파일 저장 중에도 ISR은 관성 펄스를 기록한다. count를 이전 스냅샷으로 덮지 않는다.
        self.geom = geom_id(geometry)
        self.target_position = self.req_tgt = self.hall.precise_position
        self.collision_limit = None
        self.last_apply_data = None
        self._prev_count = self._prev_target = None
        self._tracked_cache = []
        self._last_token = None
        self.fault = ''
        print('[CONFIG] 메인 설치값 적용: 하단 카운트/기준 위치 유지')

    def _snapshot(self):
        count = self.hall.pulse_count
        # 기존 C1 메시지를 읽는 Pi를 위해 제한 없는 값 100을 보낸다.
        data = dict(count=count, pos=self.geometry.count_to_percent(count),
                    limit=100, geom=self.geom, seq=self._state_seq,
                    moving=self.mode in (self.MODE_POSITION, self.MODE_DIRECTION, self.MODE_CALIB),
                    direction=self.direction, fault=self.fault)
        if self.collision_limit is not None:
            data['collision_limit'] = self.collision_limit
        return data

    def _send(self, kind, **extra):
        self._report_seq = (self._report_seq + 1) & 0xFFFFFFFF
        message = dict(t=kind, s=self.session if self.session is not None else 0,
                       q=self.generation if self.generation is not None else 0,
                       b=self.boot_id, r=self._report_seq)
        message.update(extra)
        self.xbee.send_sync(message)

    def _send_hello(self):
        geo = self.geometry
        self._send('hello', g=self.geom, home=geo.home / geo.length * 100.0,
                   max=geo.max_percent,
                   axis=dict(units=geo.units, length=geo.length,
                             minimum=geo.minimum, maximum=geo.maximum,
                             config=self.config.config_id),
                   d=self._snapshot() if self.reference_valid else None)

    def _send_state(self):
        if self.synced:
            self._state_seq = (self._state_seq + 1) & 0xFFFFFFFF
            self._send('state', d=self._snapshot())
            self.last_sync_ms = time.ticks_ms()

    def _link_live(self):
        return (self.synced and
                0 <= time.ticks_diff(time.ticks_ms(), self.last_rx_ms) < WATCHDOG_MS)

    def _allow_output(self, sign):
        if not self.config.ready or not self.reference_valid or not self._link_live():
            return False
        if sign < 0 and self.mode == self.MODE_CALIB:
            # 보정 UP: 오차로 실제로는 덜 감긴 상태일 수 있어 0% 경계를 적용하지 않는다.
            return True
        count = self.hall.pulse_count
        if not self.geometry.direction_allowed(count, sign):
            return False
        if sign > 0:
            if self.collision_limit is None:
                return False
            limit = self.geometry.percent_to_position(self.collision_limit)
            maximum = int(math.floor((limit - self.geometry.home) /
                                     self.geometry.units_per_pulse + 1e-9))
            return count < maximum
        return True

    def _halt(self, fault='', emergency=False, arrived=False, report_state=True):
        self.motor.stop()
        self.direction = DIR_STOP
        self.mode = self.MODE_E_STOP if emergency else self.MODE_IDLE
        self.emergency = emergency
        self.target_position = self.hall.precise_position
        self.req_tgt = self.target_position
        # hall.dir는 바꾸지 않는다. 정지 뒤 관성 펄스도 마지막 방향으로 계속 기록한다.
        self._prev_count = self._prev_target = None
        self.fault = fault
        self.rpt_state = ST_FAULT if fault else ST_ARRIVED if arrived else ST_STOPPED
        self.xbee.send_direction(DIR_STOP, force=True)
        self.xbee.send_status(self.hall.position)
        self._report_motion(force=True)
        if report_state:
            self._send_state()

    def handle_sync(self, message):
        kind = message.get('t')
        session, generation = message.get('s'), message.get('q')
        if any(type(n) is not int or not 0 <= n <= 0xFFFFFFFF for n in (session, generation)):
            return False
        if kind == 'query':
            if session in self._retired_sessions:
                return False
            if (session == self.session and generation != self.generation
                    and not newer(generation, self.generation)):
                return False
            try:
                values = message.get('config')
                if values is not None:
                    config = MotionConfig(values)
                    if ((session, generation) == (self.session, self.generation)
                            and config.config_id != self.config.config_id):
                        raise ValueError('config_requires_new_generation')
                    self._apply_main_config(values)
            except (OSError, ValueError, TypeError) as error:
                self._halt(fault='main_config_rejected: ' + str(error), report_state=False)
                self.synced = False
                self._send('ack', ok=False, error=self.fault, d=None)
                return False
            if (session, generation) != (self.session, self.generation):
                self._halt(report_state=False)
                self.synced = False
                if self.session is not None and session != self.session:
                    self._retired_sessions.append(self.session)
                    self._retired_sessions = self._retired_sessions[-4:]
                self.session, self.generation = session, generation
                self.collision_limit = None
                self.last_apply_data = None
                self._tracked_cache = []
                self._last_token = None
            self.last_rx_ms = time.ticks_ms()
            if self.synced and self.last_apply_data is not None:
                # 초기 ACK가 유실된 재질의에는 현재 상태를 재전송한다.
                self._send('ack', ok=True, d=self._snapshot())
            else:
                self._send_hello()
            return True
        if (kind != 'apply' or (session, generation) != (self.session, self.generation)
                or message.get('b') != self.boot_id):
            return False
        data = message.get('d')
        reason = None
        if not self.config.ready:
            reason = 'config_incomplete'
        elif not valid_state(data, allow_legacy=True) or data['geom'] != self.geom:
            reason = 'invalid_state_or_geometry'
        if reason is None:
            count = data.get('count')
            if count is None:
                count = self.geometry.percent_to_count(data['pos'])
            expected = self.geometry.count_to_percent(count)
            tolerance = self.geometry.units_per_pulse / self.geometry.length * 100.0 + 1e-5
            if abs(expected - data['pos']) > tolerance:
                reason = 'count_position_mismatch'
        if reason:
            self._halt(report_state=False)
            self.synced = False
            self.collision_limit = None
            self._send('ack', ok=False, error=reason, d=None)
            return False
        if self.last_apply_data is not None:
            if not self.synced:
                self._send('ack', ok=False, error='sync_expired', d=None)
                return False
            if data != self.last_apply_data:
                self._send('ack', ok=False, error='conflicting_apply', d=None)
                return False
            self.last_rx_ms = time.ticks_ms()
            self._send('ack', ok=True, d=self._snapshot())
            return True
        self.motor.stop()
        self.mode, self.direction, self.emergency = self.MODE_IDLE, DIR_STOP, False
        if not self.reference_valid or message.get('rehome') is True:
            # rehome: Pi의 위치 오차 보정(원점 재설정). 기준이 있어도 이 카운트로 맞춘다.
            self.hall.pulse_count = count
            self._state_seq = data.get('seq', 0)
            if message.get('rehome') is True:
                print('[CALIB] 원점 재설정 적용: count =', count)
        # 동일 부팅의 재연결은 Nano가 이미 측정한 최신 위치/관성 펄스를 덮어쓰지 않는다.
        self.reference_valid = self.synced = True
        self.target_position = self.hall.precise_position
        self.req_tgt = self.target_position
        self.fault = ''
        self.rpt_state = ST_STOPPED
        self.last_apply_data = dict(data)
        self.last_rx_ms = self.last_sync_ms = time.ticks_ms()
        self.xbee.send_direction(DIR_STOP, force=True)
        self._send('ack', ok=True, d=self._snapshot())
        print('[LOWER_SYNC_READY] 하단 기준 위치 동기화 완료')
        return True

    def handle_command(self, cmd, val, token=None):
        if not self.xbee.valid(cmd, val):
            return False
        if cmd == CMD_CALIB_JOG:
            return self._handle_calibration_jog(val)
        stop = cmd == CMD_STOP or (cmd in (CMD_DIR_LOWER, CMD_DIR_ALL) and val == DIR_STOP)
        if stop:
            if token is not None:
                self.token = token
            self._halt(emergency=cmd == CMD_STOP)
            return True
        if not self.config.ready or not self.reference_valid or not self.synced:
            self.motor.stop()
            return False
        if token is not None:
            if type(token) is not int or not 0 <= token <= 0xFFFFFFFF:
                return False
            for old_token, old_cmd, old_val, report in self._tracked_cache:
                if token == old_token:
                    if (cmd, val) != (old_cmd, old_val):
                        return False
                    self.last_rx_ms = time.ticks_ms()
                    self.xbee.send_motion(*report)
                    return True
            if not newer(token, self._last_token):
                return False
        self.last_rx_ms = time.ticks_ms()
        if cmd == CMD_HEARTBEAT:
            return True
        if cmd == CMD_COLLISION_LIMIT:
            self.collision_limit = val
            if self.direction == DIR_DOWN and not self._allow_output(1):
                self._halt(report_state=False)
            self.xbee.write(bytes([COLLISION_ACK_HEADER, val]))
            self._send_state()
            return True
        if cmd in (CMD_LOWER_B, CMD_ALL):
            if self.mode == self.MODE_POSITION and self.target_position == val and token is None:
                return True
            if (self.mode == self.MODE_IDLE and token is None and not self.fault
                    and abs(self.hall.precise_position - val) < IDLE_TARGET_TOLERANCE):
                # 이미 도착해 멈춘 위치(충돌 제한 끝 포함)로 같은 목표가 반복되면 무시한다.
                return True
        previous_direction = self.direction
        previous_mode = self.mode
        previous_target = self.target_position
        super().handle_command(cmd, val, token)
        if self.mode != previous_mode or self.target_position != previous_target:
            self._prev_count = self._prev_target = None
        if (cmd in (CMD_LOWER_B, CMD_ALL) and previous_mode == self.MODE_POSITION
                and ((previous_direction == DIR_DOWN and self.target_position > self.hall.precise_position)
                     or (previous_direction == DIR_UP and self.target_position < self.hall.precise_position))):
            self.direction = previous_direction
        if token is not None:
            report = (token, self.rpt_state, self.hall.position, int(self.req_tgt))
            self._tracked_cache.append((token, cmd, val, report))
            self._tracked_cache = self._tracked_cache[-8:]
            self._last_token = token
        if self.mode not in (self.MODE_POSITION, self.MODE_DIRECTION):
            self._send_state()
        return True

    def _handle_calibration_jog(self, val):
        """같은 방향이 반복되면 데드맨 시간만 연장한다."""
        if not self.config.ready or not self.reference_valid or not self.synced:
            self.motor.stop()
            return False
        now = time.ticks_ms()
        self.last_rx_ms = now
        if val == DIR_STOP:
            if self.mode == self.MODE_CALIB:
                self._halt()
            return True
        if self.mode != self.MODE_CALIB or self.direction != val:
            self.mode = self.MODE_CALIB
            self.direction = val
            self.emergency = False
            self._prev_count = self._prev_target = None
            self._calib_count = self.hall.pulse_count
            self._calib_change_ms = now
            self.xbee.send_direction(val)
        self._calib_deadline_ms = time.ticks_add(now, CALIBRATION_HOLD_TIMEOUT_MS)
        return True

    def _run_calibration_jog(self):
        now = time.ticks_ms()
        sign = -1 if self.direction == DIR_UP else 1 if self.direction == DIR_DOWN else 0
        if not sign or time.ticks_diff(now, self._calib_deadline_ms) > 0:
            print('[CALIB] 보정 이동 정지: 데드맨 시간 초과')
            self._halt()
            return
        count = self.hall.pulse_count
        if count != self._calib_count:
            self._calib_count = count
            self._calib_change_ms = now
        elif time.ticks_diff(now, self._calib_change_ms) >= CALIBRATION_STALL_MS:
            print('[CALIB] 보정 이동 정지: 펄스 변화 없음(끝에 닿음)')
            self._halt()
            return
        if not self._allow_output(sign):
            self._halt()
            return
        self.hall.dir = sign
        if sign > 0:
            self.motor.forward(CALIBRATION_MOTOR_DUTY)
        else:
            self.motor.backward(CALIBRATION_MOTOR_DUTY)

    def _run_position_control(self):
        target = self.geometry.clamp_percent(self.target_position)
        count = self.hall.pulse_count
        goal = self.geometry.percent_to_count(target)
        previous = self._prev_count if self._prev_target == target else None
        crossed = previous is not None and (previous - goal) * (count - goal) <= 0
        self._prev_count, self._prev_target = count, target
        if self.geometry.target_reached(count, target) or crossed:
            self._halt(arrived=True)
            return
        sign = 1 if target > self.hall.precise_position else -1
        if not self._allow_output(sign):
            self._halt()
            return
        self.hall.dir = sign
        self.direction = DIR_DOWN if sign > 0 else DIR_UP
        self.xbee.send_direction(self.direction)
        if sign > 0:
            self.motor.forward(MOTOR_MAX_DUTY)
        else:
            self.motor.backward(MOTOR_MAX_DUTY)

    def _run_direction_control(self):
        sign = -1 if self.direction == DIR_UP else 1 if self.direction == DIR_DOWN else 0
        if not sign:
            self.motor.stop()
        elif not self._allow_output(sign):
            self._halt()
        else:
            self.hall.dir = sign
            if sign > 0:
                self.motor.forward(MOTOR_MAX_DUTY)
            else:
                self.motor.backward(MOTOR_MAX_DUTY)

    def update(self):
        try:
            packet = self.xbee.receive()
            if packet is not None:
                cmd, val, token = packet
                if cmd == SYNC_CMD:
                    self.handle_sync(val)
                else:
                    self.handle_command(cmd, val, token)
            now = time.ticks_ms()
            if self.synced and not self._link_live():
                self._halt(fault='heartbeat_timeout')
                self.synced = False
                self.collision_limit = None
            if self.synced:
                if self.mode == self.MODE_POSITION:
                    self._run_position_control()
                elif self.mode == self.MODE_DIRECTION:
                    self._run_direction_control()
                elif self.mode == self.MODE_CALIB:
                    self._run_calibration_jog()
            else:
                self.motor.stop()
            if time.ticks_diff(now, self.last_status_ms) >= STATUS_REPORT_MS:
                self.last_status_ms = now
                self.xbee.send_status(self.hall.position)
                self._report_motion()
            if time.ticks_diff(now, self.last_sync_ms) >= SYNC_REPORT_MS:
                self.last_sync_ms = now
                if self.synced:
                    self._send_state()
                else:
                    self._send_hello()
            self._update_led(now)
        except Exception:
            self.motor.stop()
            self.synced = False
            self.collision_limit = None
            raise

    def calibrate(self, timeout_s=30):
        raise RuntimeError('실측 JSON과 Pi의 기준 위치 복원을 사용하세요. 자동 스톨 보정은 사용하지 않습니다.')


def main():

    controller = None

    try:

        controller = (
            LowerBodyController()
        )

        while True:

            controller.update()

            time.sleep_ms(
                MAIN_LOOP_MS
            )

    except KeyboardInterrupt:

        print(
            "\n[EXIT] KeyboardInterrupt"
        )

    except Exception as e:

        print(
            f"\n[ERR] {e}"
        )

    finally:

        if controller is not None:

            try:
                controller.motor.stop()
            except Exception:
                pass

            try:
                controller.motor.standby(
                    True
                )
            except Exception:
                pass

            try:
                controller.led.value(0)
            except Exception:
                pass

        print(
            "[EXIT] Lower body stopped"
        )

if __name__ == "__main__":
    main()
