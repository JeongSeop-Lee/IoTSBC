# -*- coding: utf-8 -*-
"""
calibration.py
허니콤 블라인드 완전 장착 후 캘리브레이션 도구.

사용법:
    python3 calibration.py --check
    python3 calibration.py --simulate
    sudo python3 calibration.py
    python3 calibration.py --check --input calibration.json

기능:
    1) 모터 방향 확인 — forward/backward가 실제로 어느 쪽인지 검증
    2) 실측 구간의 거리/펄스 → 공통 감개 유효 지름 후보 계산
    3) 감속 파라미터 튜닝 — SLOW_ZONE/SLOW_SPEED 조정 후 위치 제어 테스트
    4) 결과를 calibration.json에 저장 → motion_config.json 및 감속 설정 후보 확인
    5) 수동 메뉴는 보정/동기화 없이 A/B GPIO, C 방향 명령만 조작 (cf/cb/cs)

실측 전에는 Pi의 main.py를 종료한다(GPIO/UART 공유).
수동 메뉴는 위치를 등록/저장하지 않는다. C 실제 구동 허용 여부는 Nano 펌웨어에 따른다.
"""
import sys, signal, time, json, os, threading, argparse, ast, contextlib, math, pathlib, tempfile, hashlib, importlib.util
if sys.platform == 'win32':
    for _stream in (sys.stdout, sys.stderr):
        if hasattr(_stream, 'reconfigure'): _stream.reconfigure(encoding='utf-8')
PWMOutputDevice = DigitalOutputDevice = Button = None

# ==========================================
# GPIO 핀 (main.py와 동일)
# ==========================================
MOTOR_A_PWMA = 12; MOTOR_A_AIN1 = 23; MOTOR_A_AIN2 = 24
HALL_A1 = 16; HALL_B1 = 20

MOTOR_B_PWMB = 13; MOTOR_B_BIN1 = 5; MOTOR_B_BIN2 = 6
HALL_A2 = 21; HALL_B2 = 26

MOTOR_STBY = 25

# 하단 원단(C)은 Pi GPIO가 아닌 Nano 모터다. 같은 폴더의 main.py가 가진
# XBee 동기화/위치 저장 로직을 재사용하며 BLE 서버나 로컬 모터는 시작하지 않는다.
# UART 포트는 main.py와 동일하게 IOTSBC_XBEE_PORT 환경변수로 지정한다.
LOWER_SYNC_WAIT_SECONDS = 4.0
LOWER_STOP_WAIT_SECONDS = 2.0
LOWER_HEARTBEAT_SECONDS = 0.5
LOWER_LEGACY_MODE = False       # 구버전 Nano만 True 또는 --legacy-lower 사용


class LowerManualControl:
    """하단 원단의 XBee 제어와 종료 정지를 담당한다."""
    def __init__(self, legacy=False):
        self.legacy = legacy
        self.controller = None
        self.started = False
        self.threads = []
        self.done = threading.Event()
        self.physical = False
        self.frame_node = None

    def _start(self):
        if SIMULATION:
            print("  C: 오프라인 모드에서는 UART를 열지 않습니다."); return False
        if self.started:
            if self.legacy and (self.controller.xb_ser is None or not self.controller.xb_ser.is_open):
                return self.controller.xbee_init()
            return True
        try:
            cfg = source_config(); self.physical = cfg['physical_collision_enabled']
            if self.physical and self.legacy:
                raise RuntimeError('동적 바닥 제한에는 최신 Nano가 필요합니다. 구형 모드로 우회할 수 없습니다')
            if self.physical and _frame_anchor is None:
                raise RuntimeError('B 위치 기준 없음: --frame-position-mm 또는 확인된 --initialize-home, 메뉴 2의 B 실측이 필요합니다')
            # import만으로 main()은 실행되지 않는다. 기존 상태와 직렬 통신만
            # 사용하므로 calib의 A/B GPIO 객체와 중복해서 핀을 열지 않는다.
            import main as ctl
            self.controller = ctl
            if not self.legacy:
                ctl.load_state()
                # A는 연결되지 않았고 B는 이번 실측 기준이 유효한 동안만 저장한다.
                # 이전 세션 좌표가 main.save_state의 fallback으로 들어가지 않게 한다.
                with ctl.state_lock:
                    for motor_id in (ctl.CMD_UPPER, ctl.CMD_LOWER_F):
                        ctl.restored_position_ids.discard(motor_id)
                        ctl.local_counts.pop(str(motor_id), None)
            if self.physical and not self.bind_frame():
                self.close(); return False
            ctl.rf_running = True
            if not ctl.xbee_init():
                self.close(); return False
            self.done.clear()
            self.started = True
            # 구버전 모드에서는 최신 수신기를 실행하지 않는다. 실수로 최신 보드를
            # 연결했을 때 HELLO가 자동 상태 적용/파일 저장으로 이어지는 일을 막는다.
            workers = ((self._legacy_heartbeat,) if self.legacy else
                       (ctl.xbee_recv_loop, ctl.collision_loop, ctl.heartbeat_loop))
            for target in workers:
                thread = threading.Thread(target=target, daemon=True)
                thread.start()
                self.threads.append(thread)
            if self.legacy:
                print("  C: 구버전 Nano 모드 — 위치/정지 완료 확인 없이 방향 명령을 전송합니다.")
            else:
                ctl.request_lower_sync()
            return True
        except Exception as exc:
            print(f"  C 연결 실패: {exc} (같은 폴더의 main.py와 Pi 실행 환경 확인)")
            self.close()
            return False

    def _legacy_heartbeat(self):
        # input()으로 키 입력을 기다리는 동안에도 주기 신호를 보낸다.
        # 최신 Nano를 자동으로 구버전 처리하지 않는다. 명시적으로 선택했을 때만
        # 기존 3바이트 명령을 쓰며 최신 펌웨어의 동기화 조건은 해제하지 않는다.
        while not self.done.is_set():
            ctl = self.controller
            ctl._serial_send(bytes([ctl.RF_HEADER, ctl.CMD_HEARTBEAT, 0]))
            self.done.wait(LOWER_HEARTBEAT_SECONDS)

    def move(self, direction):
        if direction not in (1, 2):
            raise ValueError('direction must be UP(1) or DOWN(2)')
        if not self._start():
            return False
        ctl = self.controller
        if self.physical:
            if not self.bind_frame(): return False
            if _drive_dirs.get(id(motB), 0):
                stop_motor(motB); print('  B 이동을 정지했습니다. 프레임 위치를 확인한 뒤 C 명령을 다시 입력하세요.'); return False
        if self.legacy:
            return ctl._serial_send(bytes([ctl.RF_HEADER, ctl.CMD_DIR_LOWER_B, direction]))
        deadline = time.monotonic() + LOWER_SYNC_WAIT_SECONDS
        while not ctl.link_ready and time.monotonic() < deadline:
            time.sleep(0.02)
        if not ctl.link_ready:
            print("  C 이동 차단: 하단 동기화 미완료. Nano 최신 파일/기준 위치와 위 XBee 로그를 확인하세요.")
            return False
        return ctl.xbee_fwd(ctl.CMD_DIR_LOWER_B, direction)

    def bind_frame(self):
        ctl = self.controller
        if _frame_anchor is None or halB is None or motB is None:
            if self.frame_node is not None: self.frame_node.reference_valid = False
            print('  C 이동 차단: 실제 B 위치 기준을 먼저 확인하세요.'); return False
        if self.frame_node is None:
            # main의 안전 처리에서도 실제 출력과 캘리브레이션의 구동 상태를
            # 함께 정지한다. main의 motor_loop는 시작하지 않는다.
            class FrameMotor:
                def stop(_self):
                    stop_motor(motB)

            class FrameNode(ctl.MotorNode):
                @property
                def reference_valid(_self):
                    return getattr(_self, '_reference_enabled', False) and _self.hal.reference_valid

                @reference_valid.setter
                def reference_valid(_self, value):
                    _self._reference_enabled = bool(value)

            hal = FrameHallAdapter(halB, ctl.build_local_geometry(ctl.CMD_LOWER_F))
            self.frame_node = FrameNode(ctl.CMD_LOWER_F, FrameMotor(), hal, ctl.PositionController())
            with ctl.motor_lock:
                ctl.motor_nodes[ctl.CMD_LOWER_F] = self.frame_node
        node = self.frame_node; node.reference_valid = node.hal.reference_valid
        if not node.reference_valid:
            print('  C 이동 차단: B 카운트/실제 좌표가 확인한 허용 범위 밖입니다.'); return False
        self.set_frame_motion(_drive_dirs.get(id(motB), 0))
        return True

    def set_frame_motion(self, sign):
        """main의 충돌 협상이 실제 B 수동 이동/정지를 인식하게 한다."""
        ctl, node = self.controller, self.frame_node
        if ctl is None or node is None: return
        direction = ctl.DIR_DOWN if sign > 0 else ctl.DIR_UP if sign < 0 else ctl.DIR_STOP
        with ctl.motor_lock:
            node.mode = 2 if sign else 0
            node.dir = direction
            node.tgt = node.hal.precise_pos
            with ctl.state_lock:
                ctl.current_positions[ctl.CMD_LOWER_F] = node.hal.precise_pos
                ctl.target_positions[ctl.CMD_LOWER_F] = node.hal.precise_pos
                ctl.manual_directions[ctl.CMD_LOWER_F] = direction
        ctl.collision_wake.set()

    def stop(self):
        # 로컬 축만 쓰는 동안 s/q를 눌렀다고 미접속 Nano를 새로 연결하지 않는다.
        if not self.started:
            return True
        ctl = self.controller
        if self.legacy:
            return ctl._serial_send(bytes([ctl.RF_HEADER, ctl.CMD_DIR_LOWER_B, ctl.DIR_STOP]))
        ctl.lower_stop_checkpoint = True
        return ctl.xbee_fwd(ctl.CMD_DIR_LOWER_B, ctl.DIR_STOP)

    def status(self):
        if not self.started:
            return "C: 미연결 (cf/cb로 연결 및 조작)"
        if self.legacy:
            return "C: 구버전 모드 (위치/정지 완료 확인 미지원)"
        ctl = self.controller
        with ctl.state_lock:
            data = dict(ctl.lower_state or {})
        if not ctl.link_ready or not data:
            return "C: 하단 상태 동기화 대기"
        return (f"C: count={data['count']}, 위치={data['pos']:.2f}%, "
                f"이동={data.get('moving', False)}, 오류={data.get('fault') or '없음'}")

    def close(self):
        ctl = self.controller
        if ctl is None: return
        try:
            sent = self.stop() if self.started else True
            # 하단의 최종 상태를 Pi에도 저장하도록 기존 수신 루프를 잠시 유지한다.
            # 확인 없이 '정지 완료'라고 표시하지 않으며 타임아웃 뒤에는 통신을 닫는다.
            if self.started and sent and not self.legacy and ctl.link_ready:
                deadline = time.monotonic() + LOWER_STOP_WAIT_SECONDS
                while ctl.lower_stop_checkpoint and time.monotonic() < deadline:
                    time.sleep(0.02)
                if ctl.lower_stop_checkpoint:
                    print("  C 정지 상태 저장 미확인: 하단 상태/XBee 연결을 확인하세요.")
            elif not sent:
                print("  C 정지 명령 전송 실패: 하단 상태/XBee 연결을 확인하세요.")
        finally:
            ctl.rf_running = False
            self.done.set()
            ctl.collision_wake.set()
            for thread in self.threads:
                thread.join(timeout=1.0)
            ctl._close_xbee()
            self.set_frame_motion(0)
            with ctl.motor_lock:
                if self.frame_node is not None and ctl.motor_nodes.get(ctl.CMD_LOWER_F) is self.frame_node:
                    del ctl.motor_nodes[ctl.CMD_LOWER_F]
            self.frame_node = None
            self.controller = None
            self.started = False
            self.threads.clear()


def ensure_lower_manual():
    global lower_manual
    if lower_manual is None:
        lower_manual = LowerManualControl(
            legacy=LOWER_LEGACY_MODE or '--legacy-lower' in sys.argv)
    return lower_manual

# ==========================================
# 드라이버 클래스 (main.py와 동일)
# ==========================================
class TB6612FNG:
    def __init__(self, pwm_pin, in1_pin, in2_pin):
        load_gpio()
        self.pwm = PWMOutputDevice(pwm_pin, frequency=LOCAL_PWM_HZ)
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


class HallCounter:
    """캘리브레이션용 — total_pulses 제한 없이 순수 카운트만 한다."""
    def __init__(self, pin_a, pin_b):
        load_gpio()
        self.count = 0; self.travel_count = 0; self.dir = 1
        self._pa = Button(pin_a, pull_up=True)
        self._pb = Button(pin_b, pull_up=True)
        self._pa.when_released = self._isr

    def _isr(self):
        # 현재 main.py의 HallSensorLinux와 같은 A 상승 1x 집계.
        # 현재 펌웨어는 B상 대신 마지막 구동 명령 방향을 사용한다.
        self.count += self.dir
        self.travel_count += self.dir

    def reset(self):
        self.count = 0

# ==========================================
# 전역
# ==========================================
stby = None
motA = None; halA = None
motB = None; halB = None
lower_manual = None
running = True
CALIB_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'calibration.json')
BASE = pathlib.Path(__file__).resolve().parent
SOURCE_DIR = BASE
SIMULATION = False
MOVE_TIMEOUT_SECONDS = 60.0
STALL_TIMEOUT_SECONDS = 3.0
MANUAL_TIMEOUT_SECONDS = 120.0
REVERSAL_SETTLE_SECONDS = 0.08
MANUAL_SPEED = 1.0
LOCAL_PWM_HZ = 1000
FRAME_POSITION_MM = None
INITIALIZE_HOME = False
_frame_anchor = None
_sim_time = 0.0
_sim_motors = []
_drive_dirs = {}
_last_dirs = {}
_stopped_at = {}
_refs = {}
_measurements = {}
_measurement_config = None
MAIN_KEYS = ('REFERENCE_LENGTH_MM', 'UPPER_DRUM_RADIUS_MM', 'UPPER_PULSES_PER_REV',
    'UPPER_TOTAL_PULSES', 'UPPER_HOME_MM', 'UPPER_MAX_TRAVEL_MM', 'FRAME_DRUM_RADIUS_MM',
    'FRAME_PULSES_PER_REV', 'FRAME_TOTAL_PULSES', 'FRAME_HOME_MM', 'FRAME_MAX_TRAVEL_MM',
    'MIN_BLIND_GAP_MM', 'LOCAL_MOTOR_PWM_HZ', 'POSITION_SLOW_ZONE_PERCENT',
    'POSITION_SLOW_SPEED', 'POSITION_FAST_SPEED', 'MANUAL_MOTOR_SPEED', 'MOTOR_LOOP_SECONDS',
    'POSITION_REPORT_SECONDS', 'POSITION_SAVE_SECONDS', 'FRAME_BODY_THICKNESS_MM',
    'LOWER_END_BAR_THICKNESS_MM', 'BOTTOM_CLEARANCE_MM', 'LOWER_PHYSICAL_HOME_OFFSET_MM',
    'FRAME_REFERENCE_OFFSET_MM')
LOWER_KEYS = ('HALL_TOTAL_PULSES', 'MOTOR_PWM_FREQ',
    'MOTOR_MIN_DUTY', 'MOTOR_MAX_DUTY', 'POSITION_SLOW_ZONE', 'POSITION_DEADBAND',
    'POSITION_SLOW_DUTY', 'MAIN_LOOP_MS', 'STATUS_REPORT_MS', 'REVERSAL_SETTLE_MS')
PIN_KEYS = ('MOTOR_A_PWMA', 'MOTOR_A_AIN1', 'MOTOR_A_AIN2', 'HALL_A1', 'HALL_B1',
    'MOTOR_B_PWMB', 'MOTOR_B_BIN1', 'MOTOR_B_BIN2', 'HALL_A2', 'HALL_B2', 'MOTOR_STBY')

# 실시간 카운트 표시용
_monitor_active = False
_monitor_thread = None

def cleanup(*_):
    global running
    running = False
    shutdown()
    print("\n정리 완료.")
    sys.exit(0)

def init_hw():
    global stby, motA, halA, motB, halB, LOCAL_PWM_HZ
    cfg = source_config()
    LOCAL_PWM_HZ = cfg['main']['LOCAL_MOTOR_PWM_HZ']
    for key in PIN_KEYS: globals()[key] = cfg["main"][key]
    load_gpio()
    stby = DigitalOutputDevice(MOTOR_STBY, initial_value=False)
    motA = TB6612FNG(MOTOR_A_PWMA, MOTOR_A_AIN1, MOTOR_A_AIN2)
    halA = HallCounter(HALL_A1, HALL_B1)
    motB = TB6612FNG(MOTOR_B_PWMB, MOTOR_B_BIN1, MOTOR_B_BIN2)
    halB = HallCounter(HALL_A2, HALL_B2)
    if FRAME_POSITION_MM is not None: set_frame_reference(FRAME_POSITION_MM, cfg['axes']['frame'])
    elif INITIALIZE_HOME and cfg['axes']['frame'].units == 'mm': set_frame_reference(cfg['axes']['frame'].home, cfg['axes']['frame'])
    stby.on()
    print("하드웨어 초기화 완료. 튜닝 전 실측 기준점을 등록하세요.")
    return cfg

def _monitor_loop(mot_label, hal):
    """0.2초마다 현재 카운트를 한 줄로 갱신한다."""
    while _monitor_active:
        sys.stdout.write(f"\r  [{mot_label}] 현재 카운트: {hal.count:>8d}  ")
        sys.stdout.flush()
        time.sleep(0.2)
    sys.stdout.write("\r" + " " * 50 + "\r")
    sys.stdout.flush()

def start_monitor(label, hal):
    global _monitor_active, _monitor_thread
    if SIMULATION: return
    _monitor_active = True
    _monitor_thread = threading.Thread(target=_monitor_loop, args=(label, hal), daemon=True)
    _monitor_thread.start()

def stop_monitor():
    global _monitor_active
    _monitor_active = False
    if _monitor_thread: _monitor_thread.join(timeout=1)

# ==========================================
# 1. 모터 방향 확인
# ==========================================
def test_direction():
    print('\n방향 확인: 접힘 스택과 주변 기구에 여유가 있는 위치에서 진행하세요.')
    _refs.clear()
    for name,mot,hal in [('상단(A)',motA,halA),('하단프레임(B)',motB,halB)]:
        for sign,label in [(1,'forward'),(-1,'backward')]:
            input(f'  Enter → {name} {label} 0.3초 작동')
            before=hal.count
            try: drive_motor(mot,hal,sign,min(MANUAL_SPEED,0.5)); wait(0.3)
            finally: stop_motor(mot)
            wait(REVERSAL_SETTLE_SECONDS)
            ans=input('  실제 방향 (내림/올림/모름): ').strip()
            print(f'  {name} {label}: ΔP={hal.count-before}, 실제 방향={ans}')
        print('  기본 매핑은 forward=내림/전개입니다. 반대이면 배선과 방향 매핑을 먼저 수정하세요.')


# ==========================================
# 2. total_pulses 실측
# ==========================================
def measure_pulses():
    global _measurement_config
    print('\n실측: 접힘 스택을 포함한 실제 시작/끝 좌표를 확인하세요.')
    print('구간 Δx/ΔP와 설정된 PPR로 공통 감개 유효 지름 후보를 계산합니다. TOTAL은 참고값입니다.')
    cfg=source_config(); results={}; _refs.clear(); _measurements.clear()
    _measurement_config = cfg
    if isinstance(lower_manual, LowerManualControl) and lower_manual.started and lower_manual.physical: lower_manual.close()
    for key,name,mot,hal in [('upper','상단(A)',motA,halA),('frame','하단프레임(B)',motB,halB)]:
        base=cfg['axes'][key]; _refs.pop(key,None)
        if key=='frame': invalidate_frame_reference()
        print(f'\n{name}: 허용 좌표 {base.minimum:g} ~ {base.maximum:g} {base.units}')
        start=read_coordinate('  실측 시작점 좌표',base.minimum)
        end=read_coordinate('  실측 끝점 좌표',base.maximum)
        if not base.minimum<=start<end<=base.maximum: raise ValueError('실측 구간이 코드 허용 범위 밖입니다')
        input('  실제 기구를 시작점에 정렬한 뒤 Enter (자동 홈 탐색 아님)')
        hal.reset()
        outbound=positive_int(capture_segment(name,mot,hal,1),'실측 펄스'); returned=None
        if input('  시작점으로 돌아와 검증할까요? (y/n): ').strip().lower()=='y':
            returned=positive_int(capture_segment(name,mot,hal,-1),'복귀 펄스')
            deviation=abs(returned-outbound)/outbound
            print(f'  왕복 차이 {deviation*100:.2f}% (전개 {outbound},복귀 {returned})')
            if deviation>0.05: raise ValueError('왕복 오차 5% 초과: 슬립/백래시/방향을 확인하고 재측정하세요')
            hal.reset()
        geo=measured_geometry(cfg,key,start,end,outbound)
        if returned is None: hal.count=geo.count_max
        _refs[key]=geo
        if key=='frame' and geo.units=='mm': set_frame_reference(geo.count_to_position(hal.count), geo)
        k=(end-start)/outbound; total=positive_int(round((base.maximum-base.minimum)/k),'코드 TOTAL')
        results[key]=total
        _measurements[key]={'start':start,'end':end,'units':base.units,'outbound_pulses':outbound,
            'return_pulses':returned,'units_per_pulse':k,'code_total_pulses':total}
        print(f'  실측 ΔP={outbound}, k={k:.8g} {base.units}/pulse → 코드 TOTAL={total}')
    return results


# ==========================================
# 3. 감속 파라미터 튜닝
# ==========================================
def tune_slowdown(calib):
    cfg=source_config(); v=cfg['main']
    params={'slow_zone':v['POSITION_SLOW_ZONE_PERCENT'],'slow_speed':v['POSITION_SLOW_SPEED'],'fast_speed':v['POSITION_FAST_SPEED']}
    validate_params(params)
    for key,name,mot,hal in [('upper','상단(A)',motA,halA),('frame','하단프레임(B)',motB,halB)]:
        if key not in calib or key not in _refs: raise ValueError('이번 세션에서 실측 기준점과 구간을 먼저 등록하세요')
        geo=_refs[key]
        while True:
            print(f'\n{name}: {params}, 현재 {geo.count_to_position(hal.count):g} {geo.units}')
            text=input('  목표 % (0~100,q=다음 축): ').strip()
            if text.lower()=='q': break
            try:
                target=number(float(text),'목표 %',0,100); start_monitor(name,hal)
                pos=drive_to_target(mot,hal,geo,target,**params)
                print(f'\n  정지 위치 {pos:.6g} {geo.units},P={hal.count}')
            except (ValueError,RuntimeError,TimeoutError) as exc: print('\n  튜닝 중단: '+str(exc))
            finally: stop_motor(mot); stop_monitor()
            if input('  파라미터 수정? (y/n): ').strip().lower()=='y':
                candidate=dict(params)
                try:
                    for key2 in candidate:
                        val=input(f'    {key2} (현재 {candidate[key2]}): ').strip()
                        if val: candidate[key2]=float(val)
                    validate_params(candidate); params=candidate
                except ValueError as exc: print('  설정 유지: '+str(exc))
    return params


# ==========================================
# 결과 저장 및 안내
# ==========================================
def save_results(pulses,params):
    cfg=source_config()
    if _measurement_config is None:
        raise ValueError('이번 세션의 실측 설정 기록이 없습니다. 다시 실측하세요')
    if _measurement_config['source_sha256'] != cfg['source_sha256']:
        raise ValueError('실측 이후 코드/설정 파일이 변경되었습니다. 변경된 설정으로 다시 실측하세요')
    output = pathlib.Path(CALIB_FILE).resolve()
    sources = {(SOURCE_DIR / name).resolve() for name in cfg['source_sha256']}
    if output in sources or output == pathlib.Path(__file__).resolve():
        raise ValueError('실측 결과는 제어 코드/설정과 다른 파일에 저장하세요')
    settings,cfg=result_settings(pulses,params,_measurements,cfg)
    data={'format':'iotsbc-calibration','version':3,'total_pulses':dict(pulses),
        'total_pulses_role':'diagnostic_only','position_controller':dict(params),
        'measurements':{key:dict(value) for key,value in _measurements.items()},
        'source_snapshot':_result_snapshot(cfg),'recommendations':settings,
        'source_sha256':dict(cfg['source_sha256']),
        'measured_at':time.strftime('%Y-%m-%d %H:%M:%S'),
        'counting':'Pi upper/frame: 1x Hall A rising edge, signed by Hall B'}
    atomic_json(CALIB_FILE,data)
    print('\n결과 저장됨: '+str(CALIB_FILE))
    print('TOTAL은 진단 기록입니다. 현재 거리 환산은 motion_config.json의 지름/PPR를 사용합니다.')
    print('현재 PPR를 유지할 때의 축별 유효 감개 지름 후보 (자동 평균/적용하지 않음):')
    for key,candidate in settings['motion_config.json']['per_axis_spool_diameter_mm'].items():
        print(f'  {key}: {candidate:.8g} mm')
    print('세 축의 동일 감개/PPR 전제를 확인하고 공통 spool_diameter_mm 값을 결정하세요. C축은 이번 실측에 포함되지 않았습니다.')
    print('height_mm/lower_body_height_mm/safety_gap_mm는 별도 실측값을 유지합니다. 거리/펄스만으로 지름과 PPR를 동시에 추정할 수 없습니다.')
    print('확정한 동일 motion_config.json을 Pi/Nano에 적용하고 함께 재시작하세요.')
    print('main.py 감속 제어 설정 후보:')
    for key in ('POSITION_SLOW_ZONE_PERCENT','POSITION_SLOW_SPEED','POSITION_FAST_SPEED'):
        print(f'  {key} = {settings["main.py"][key]}')
    print('기존 상태 파일은 백업하고 보정 변경 후 배포 안내대로 실제 홈 기준을 재등록하세요.')
    print('허니콤 HTML용 blind-calibration.json과 이 실측 결과는 서로 다른 형식입니다.')
    return data


# ==========================================
# 메인 메뉴
# ==========================================
def main():
    print('허니콤 캘리브레이션 — main.py와 동시에 실행하지 마세요.')
    print('자동 원점 탐색을 하지 않습니다. 실제 기구의 기준점과 여유를 확인하세요.')
    cfg=None; calib={}; params={}
    while True:
        sel=input('\n1 방향 확인 / 2 실측 / 3 감속 튜닝 / 4 수동 / 5 저장 종료 / q 종료: ').strip().lower()
        try:
            if sel=='q': return
            if sel=='4':
                manual_only = cfg is None
                try:
                    if manual_only: init_manual_hw()
                    manual_control()
                finally:
                    if manual_only: close_manual_hw()
                continue
            if sel not in ('1', '2', '3', '5'):
                print('선택을 확인하세요.'); continue
            if cfg is None:
                cfg=init_hw()
                params={'slow_zone':cfg['main']['POSITION_SLOW_ZONE_PERCENT'],
                    'slow_speed':cfg['main']['POSITION_SLOW_SPEED'],'fast_speed':cfg['main']['POSITION_FAST_SPEED']}
            if sel=='1': test_direction()
            elif sel=='2': calib={}; calib=measure_pulses()
            elif sel=='3': params=tune_slowdown(calib)
            elif sel=='5': save_results(calib,params); return
        except (OSError,ValueError,RuntimeError,TimeoutError) as exc:
            stop_motor(motA); stop_motor(motB); stop_monitor(); print('작업 중단: '+str(exc))


def init_manual_hw():
    """Manual GPIO setup uses only pin/PWM constants, not installation or Nano sources."""
    global stby, motA, halA, motB, halB, LOCAL_PWM_HZ
    if (SOURCE_DIR/'main.py').exists():
        values, _, _ = read_source(SOURCE_DIR/'main.py', PIN_KEYS+('LOCAL_MOTOR_PWM_HZ',))
        for key in PIN_KEYS: globals()[key] = values[key]
        LOCAL_PWM_HZ = values['LOCAL_MOTOR_PWM_HZ']
    pins = [globals()[key] for key in PIN_KEYS]
    if len(set(pins)) != len(pins) or any(type(pin) is not int or pin < 0 for pin in pins):
        raise ValueError('모터/Hall/STBY 핀은 중복 없는 GPIO 정수여야 합니다')
    positive_int(LOCAL_PWM_HZ, 'LOCAL_MOTOR_PWM_HZ')
    load_gpio()
    stby = DigitalOutputDevice(MOTOR_STBY, initial_value=False)
    motA = TB6612FNG(MOTOR_A_PWMA, MOTOR_A_AIN1, MOTOR_A_AIN2)
    halA = HallCounter(HALL_A1, HALL_B1)
    motB = TB6612FNG(MOTOR_B_PWMB, MOTOR_B_BIN1, MOTOR_B_BIN2)
    halB = HallCounter(HALL_A2, HALL_B2)
    stby.on()


def close_manual_hw():
    global stby, motA, halA, motB, halB
    try:
        for motor in (motA, motB):
            if motor is not None: motor.stop()
    finally:
        if stby is not None: stby.off()
        for device in (motA, motB, halA, halB):
            if device is not None:
                for name in ('pwm', 'in1', 'in2', '_pa', '_pb'):
                    pin = getattr(device, name, None)
                    if pin is not None: pin.close()
        if stby is not None: stby.close()
        stby = motA = halA = motB = halB = None


class DirectLowerManual:
    """Send existing F0 direction/stop/heartbeat frames; no sync or state writes."""
    def __init__(self):
        self.port = None
        self.lock = threading.Lock()
        self.done = threading.Event()
        self.worker = None
        self.error = None

    def send(self, cmd, value):
        with self.lock:
            if self.error is not None and (cmd, value) != (0x31, 0):
                raise OSError('C UART 연결 오류: ' + str(self.error))
            if self.port.write(bytes((0xF0, cmd, value))) != 3:
                raise OSError('C UART 명령 일부만 전송됨')

    def move(self, direction):
        if direction not in (1, 2): raise ValueError('C 방향은 UP=1/DOWN=2입니다')
        if self.port is None:
            try: import serial
            except ImportError as exc: raise RuntimeError('C 조작에는 pyserial이 필요합니다') from exc
            self.port = serial.Serial(os.environ.get('IOTSBC_XBEE_PORT', '/dev/ttyAMA0'),
                                      9600, timeout=0.1, write_timeout=1)
            self.worker = threading.Thread(target=self._heartbeat, daemon=True)
            self.worker.start()
        self.send(0x31, direction)

    def _heartbeat(self):
        while not self.done.is_set():
            try: self.send(0xC0, 0)
            except Exception as exc:
                self.error = exc
                self.done.set()
                return
            self.done.wait(LOWER_HEARTBEAT_SECONDS)

    def stop(self):
        if self.port is not None: self.send(0x31, 0)

    def close(self):
        self.done.set()
        try:
            if self.worker is not None: self.worker.join(timeout=2)
            self.stop()
        finally:
            if self.port is not None: self.port.close()


def manual_control():
    print('\n수동: af/ab,bf/bb,cf/cb,as/bs/cs(축별 정지),s(전체 정지),q(정지 후 종료)')
    print('위치 제한/보정/저장 없이 방향만 조작합니다. C는 명령 송신만 확인합니다.')
    # Stop/close any normal synchronization worker before owning the raw UART.
    if lower_manual is not None and lower_manual.started: lower_manual.close()
    stop_monitor()
    direct = DirectLowerManual()
    directions = {}
    last_directions = dict(_last_dirs)
    stopped_at = dict(_stopped_at)

    def stop_local(motor):
        ident = id(motor)
        prev = directions.get(ident, _drive_dirs.get(ident, 0))
        motor.stop()
        if prev:
            last_directions[ident] = _last_dirs[ident] = prev
            stopped_at[ident] = _stopped_at[ident] = now()
        directions[ident] = _drive_dirs[ident] = 0

    try:
        stop_local(motA); stop_local(motB)
        while True:
            cmd=input('  > ').strip().lower()
            if cmd in ('af','ab','bf','bb'):
                mot,hal=(motA,halA) if cmd[0]=='a' else (motB,halB)
                sign = 1 if cmd[1]=='f' else -1
                # Keep reversal dead time without invoking reference, collision,
                # stall or synchronized-position logic from normal operation.
                if directions.get(id(mot), 0) not in (0, sign):
                    stop_local(mot)
                if last_directions.get(id(mot), 0) not in (0, sign):
                    remaining = REVERSAL_SETTLE_SECONDS - (now() - stopped_at.get(id(mot), now()))
                    if remaining > 0: wait(remaining)
                hal.dir = sign
                (mot.forward if sign > 0 else mot.backward)(MANUAL_SPEED)
                directions[id(mot)] = _drive_dirs[id(mot)] = sign
                last_directions[id(mot)] = _last_dirs[id(mot)] = sign
                print('  '+cmd)
            elif cmd in ('cf','cb'):
                direct.move(2 if cmd=='cf' else 1)
                print('  C 방향 명령 전송 (실제 구동 여부는 Nano에서 결정)')
            elif cmd in ('as','bs'):
                stop_local(motA if cmd=='as' else motB)
            elif cmd=='cs':
                direct.stop()
            elif cmd=='s':
                stop_local(motA); stop_local(motB); direct.stop()
            elif cmd=='q': break
            else: print('  af/ab/bf/bb/cf/cb/as/bs/cs/s/q')
    finally:
        try:
            try: stop_local(motA)
            finally: stop_local(motB)
        finally:
            direct.close()


def number(v, name, lo=None, hi=None):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise ValueError(name + ': 유한한 숫자가 필요합니다')
    if (lo is not None and v < lo) or (hi is not None and v > hi): raise ValueError(name + ': 허용 범위 밖입니다')
    return v


def positive(v, name):
    number(v, name, 0)
    if not v: raise ValueError(name + ': 양수가 필요합니다')
    return v


def positive_int(v, name):
    positive(v, name)
    if int(v) != v: raise ValueError(name + ': 양의 정수가 필요합니다')
    return int(v)


def read_source(path, names, motion_config=None):
    """설정 대입식만 해석한다. main/Nano 모듈을 import하거나 호출하지 않는다."""
    raw = pathlib.Path(path).read_bytes(); src = raw.decode('utf-8-sig')
    try: tree = ast.parse(src, filename=str(path))
    except SyntaxError as exc: raise ValueError(str(path) + ': Python 문법 오류: ' + str(exc)) from exc
    assignments = {}
    for node in tree.body:
        if not isinstance(node, ast.Assign): continue
        for target in node.targets:
            if isinstance(target, ast.Name): assignments[target.id] = node.value
    missing = set(names)-assignments.keys()
    if missing: raise ValueError(str(path) + ': 설정 누락 ' + ', '.join(sorted(missing)))
    vals = {}; resolving = set()

    def resolve(name):
        if name in vals: return vals[name]
        if name in resolving: raise ValueError(name + ': 순환 설정 참조')
        if name not in assignments: raise ValueError(name + ': 설정 참조 누락')
        resolving.add(name)
        try: vals[name] = evaluate(assignments[name])
        except ValueError as exc: raise ValueError(name + ': ' + str(exc)) from exc
        finally: resolving.remove(name)
        return vals[name]

    def evaluate(node):
        try:
            literal = ast.literal_eval(node)
        except (ValueError, TypeError):
            pass
        else:
            if literal is None or type(literal) in (int, float, bool):
                return literal
            raise ValueError('숫자 또는 None 설정이 필요합니다')
        if isinstance(node, ast.Name): return resolve(node.id)
        if (isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name)
                and node.value.id == 'motion_config' and motion_config is not None
                and node.attr in (*motion_config.KEYS, 'ready', 'radius_mm')):
            return getattr(motion_config, node.attr)
        if isinstance(node, ast.IfExp):
            condition = evaluate(node.test)
            if type(condition) is not bool: raise ValueError('조건은 bool이어야 합니다')
            return evaluate(node.body if condition else node.orelse)
        raise ValueError('리터럴/설정 참조/motion_config 조건식만 지원합니다')

    for name in names: resolve(name)
    vals = {name: vals[name] for name in names}
    return vals, tree, hashlib.sha256(raw).hexdigest()


def source_config():
    # 하드웨어 의존성이 없는 공통 모듈만 로드한다. --source-dir의 파일을
    # 사용하므로 다른 체크아웃을 검사할 때도 거리식과 설정이 섞이지 않는다.
    shared_path = SOURCE_DIR/'motion_safety.py'
    shared_raw = shared_path.read_bytes()
    spec = importlib.util.spec_from_file_location('_calibration_motion_safety', shared_path)
    shared = importlib.util.module_from_spec(spec)
    try: exec(compile(shared_raw, str(shared_path), 'exec'), shared.__dict__)
    except (SyntaxError, ImportError) as exc: raise ValueError('motion_safety.py 로드 실패: ' + str(exc)) from exc
    config_path = SOURCE_DIR/'motion_config.json'
    config_raw = config_path.read_bytes()
    motion = shared.MotionConfig(json.loads(config_raw.decode('utf-8-sig')))
    if not motion.ready:
        raise ValueError('motion_config.json 미입력 항목: ' + motion.reason + '. 실측 기본 설정을 먼저 입력하세요')
    vals, _, digest = read_source(SOURCE_DIR/'main.py', MAIN_KEYS+PIN_KEYS, motion)
    low, _, low_digest = read_source(SOURCE_DIR/'lower_body.py', LOWER_KEYS)
    cls = shared.AxisGeometry; L = vals['REFERENCE_LENGTH_MM']; travel = vals['FRAME_MAX_TRAVEL_MM']
    if travel is not None and L is None: raise ValueError('프레임 범위 설정에는 REFERENCE_LENGTH_MM이 필요합니다')
    axes = {'upper': cls(vals['UPPER_TOTAL_PULSES'], L, vals['UPPER_DRUM_RADIUS_MM'], vals['UPPER_PULSES_PER_REV'], vals['UPPER_HOME_MM'], 0, vals['UPPER_MAX_TRAVEL_MM']),
            'frame': cls(vals['FRAME_TOTAL_PULSES'], L, vals['FRAME_DRUM_RADIUS_MM'], vals['FRAME_PULSES_PER_REV'], vals['FRAME_HOME_MM'], 0 if travel is None else L-travel, L),
            'lower': motion.axis(low['HALL_TOTAL_PULSES'])}
    pins = [vals[k] for k in PIN_KEYS]
    if len(set(pins)) != len(pins) or any(isinstance(v, bool) or not isinstance(v, int) or v < 0 for v in pins):
        raise ValueError('Pi 모터/Hall/STBY 핀은 중복 없는 GPIO 정수여야 합니다')
    validate_params({'slow_zone': vals['POSITION_SLOW_ZONE_PERCENT'], 'slow_speed': vals['POSITION_SLOW_SPEED'], 'fast_speed': vals['POSITION_FAST_SPEED']})
    positive_int(vals['LOCAL_MOTOR_PWM_HZ'], 'LOCAL_MOTOR_PWM_HZ')
    number(vals['MANUAL_MOTOR_SPEED'], 'MANUAL_MOTOR_SPEED', 0, 1)
    for key in ('MOTOR_LOOP_SECONDS', 'POSITION_REPORT_SECONDS', 'POSITION_SAVE_SECONDS'): positive(vals[key], key)
    gap = vals['MIN_BLIND_GAP_MM']
    if gap is not None:
        number(gap, 'MIN_BLIND_GAP_MM', 0)
        if L is None or gap >= L: raise ValueError('MIN_BLIND_GAP_MM에는 유효한 mm 길이와 gap<L이 필요합니다')
    for key in ('MOTOR_MIN_DUTY', 'MOTOR_MAX_DUTY', 'POSITION_SLOW_DUTY'):
        number(low[key], key, 0, 1023)
        if int(low[key]) != low[key]: raise ValueError(key + ': 정수가 필요합니다')
    if low['MOTOR_MIN_DUTY'] > low['MOTOR_MAX_DUTY']: raise ValueError('Nano 최소 duty가 최대 duty보다 큽니다')
    for key in ('MOTOR_PWM_FREQ', 'MAIN_LOOP_MS', 'STATUS_REPORT_MS'): positive_int(low[key], key)
    for key in ('POSITION_SLOW_ZONE', 'POSITION_DEADBAND'):
        number(low[key], key, 0, 100)
    number(low['REVERSAL_SETTLE_MS'], 'REVERSAL_SETTLE_MS', 0)
    dims = [vals[k] for k in ('FRAME_BODY_THICKNESS_MM', 'LOWER_END_BAR_THICKNESS_MM',
                             'BOTTOM_CLEARANCE_MM', 'LOWER_PHYSICAL_HOME_OFFSET_MM')]
    number(vals['FRAME_REFERENCE_OFFSET_MM'], 'FRAME_REFERENCE_OFFSET_MM')
    physical = not all(v is None for v in dims)
    if physical:
        if any(v is None for v in dims) or L is None:
            raise ValueError('동적 바닥 제한에는 mm 기준 길이와 네 가지 기구 치수가 모두 필요합니다')
        for key in ('FRAME_BODY_THICKNESS_MM', 'LOWER_END_BAR_THICKNESS_MM', 'BOTTOM_CLEARANCE_MM'):
            number(vals[key], key, 0)
        number(vals['LOWER_PHYSICAL_HOME_OFFSET_MM'], 'LOWER_PHYSICAL_HOME_OFFSET_MM')
        if axes['frame'].units != 'mm' or axes['lower'].units != 'mm':
            raise ValueError('동적 바닥 제한에는 프레임과 C축 모두 mm 길이 보정이 필요합니다')
    return {'main': vals, 'lower': low, 'axes': axes, 'axis_cls': cls, 'physical_collision_enabled': physical,
            'motion_config': motion, 'motion_values': {key: getattr(motion, key) for key in motion.KEYS},
            'source_sha256': {'main.py': digest, 'lower_body.py': low_digest,
                              'motion_safety.py': hashlib.sha256(shared_raw).hexdigest(),
                              'motion_config.json': hashlib.sha256(config_raw).hexdigest()}}


def validate_frame_position(y, geo):
    number(y, 'B 실측 좌표')
    if geo.units != 'mm': raise ValueError('--frame-position-mm에는 B축 mm 길이 보정이 필요합니다')
    if not geo.minimum <= y <= geo.maximum: raise ValueError('B 실측 좌표가 코드 허용 범위 밖입니다')
    return y


def set_frame_reference(y, geo):
    global _frame_anchor
    validate_frame_position(y, geo)
    if halB is None or not isinstance(halB.travel_count, int): raise ValueError('B 누적 Hall 카운터가 준비되지 않았습니다')
    _frame_anchor = {'position': y, 'baseline': halB.travel_count, 'k': geo.units_per_pulse}
    return dict(_frame_anchor)


def invalidate_frame_reference():
    global _frame_anchor
    _frame_anchor = None
    if isinstance(lower_manual, LowerManualControl) and lower_manual.frame_node is not None:
        lower_manual.frame_node.reference_valid = False


class FrameHallAdapter:
    def __init__(self, counter, geometry):
        self.counter = counter; self.geometry = geometry; self._last = geometry.home

    @property
    def position_units(self):
        anchor = _frame_anchor
        if anchor is not None:
            self._last = anchor['position']+(self.counter.travel_count-anchor['baseline'])*anchor['k']
        return self._last

    @property
    def reference_valid(self):
        if _frame_anchor is None: return False
        pos = self.position_units
        return math.isfinite(pos) and self.geometry.units == 'mm' and self.geometry.minimum <= pos <= self.geometry.maximum

    @property
    def precise_pos(self): return self.position_units/self.geometry.length*100

    @property
    def pos(self): return max(0, min(100, int(self.precise_pos+1e-9)))

    @property
    def count(self):
        # 명령 목표용 percent_to_count는 범위를 자른다. 실제 프레임 기록은
        # 끝점 밖의 관성 펄스도 보존해야 main의 위치 저장과 제한이 일치한다.
        return int(round((self.position_units-self.geometry.home)/self.geometry.units_per_pulse))

    @property
    def dir(self): return self.counter.dir

    @dir.setter
    def dir(self, value): self.counter.dir = value


def sync_frame_motion(sign):
    link = lower_manual
    if isinstance(link, LowerManualControl): link.set_frame_motion(sign)


def frame_output_lock(motor):
    # XBee 통신 루프도 이 잠금으로 B 출력을 정지한다.
    link = lower_manual
    if motor is motB and isinstance(link, LowerManualControl) and link.controller is not None:
        return link.controller.motor_lock
    return contextlib.nullcontext()


def require_physical_motion(mot, sign):
    link = lower_manual
    if mot is not motB or sign <= 0 or not isinstance(link, LowerManualControl) or not link.started or not link.physical: return
    if not link.bind_frame(): raise RuntimeError('B 이동 차단: 확인된 프레임 위치가 필요합니다')
    if not link.controller.link_ready: raise RuntimeError('B 이동 차단: C 동기화를 확인하세요')
    allowed = link.controller._frame_floor_allowed()
    if allowed is not True:
        reason = 'C 접힘/현재 높이를 담을 바닥 공간이 부족합니다' if allowed is False else 'C 동적 제한 확인 대기입니다. 정지 후 상태를 확인하고 재시도하세요'
        raise RuntimeError('B 이동 차단: '+reason)


def load_gpio():
    global PWMOutputDevice, DigitalOutputDevice, Button
    if PWMOutputDevice is not None and DigitalOutputDevice is not None and Button is not None: return
    os.environ.setdefault('GPIOZERO_PIN_FACTORY', 'lgpio')
    try:
        from gpiozero import PWMOutputDevice as pwm, DigitalOutputDevice as out, Button as button
    except ImportError as exc: raise RuntimeError('Pi의 gpiozero/lgpio가 필요합니다. --check/--simulate는 하드웨어 없이 실행할 수 있습니다') from exc
    PWMOutputDevice, DigitalOutputDevice, Button = pwm, out, button


def now():
    return _sim_time if SIMULATION else time.monotonic()


def wait(dt):
    global _sim_time
    if SIMULATION:
        _sim_time += dt
        for mot in _sim_motors: mot.advance(dt)
    else: time.sleep(dt)


def stop_motor(mot):
    if mot is not None:
        with frame_output_lock(mot):
            ident = id(mot); prev = _drive_dirs.get(ident, 0)
            mot.stop(); _drive_dirs[ident] = 0
            if prev: _last_dirs[ident] = prev; _stopped_at[ident] = now()
            if mot is motB: sync_frame_motion(0)


def drive_motor(mot, hal, sign, speed):
    if sign not in (-1, 1): raise ValueError('구동 방향은 -1 또는 +1입니다')
    positive(speed, 'PWM'); number(speed, 'PWM', 0, 1)
    ident = id(mot); prev = _drive_dirs.get(ident, 0)
    if prev and prev != sign: stop_motor(mot)
    if (prev or _last_dirs.get(ident, 0)) not in (0, sign):
        remaining = REVERSAL_SETTLE_SECONDS-(now()-_stopped_at.get(ident, now()))
        if remaining > 0: wait(remaining)
    # 반전 대기 중 링크/제한이 바뀔 수 있다. 출력 직전 검사와 상태 반영을
    # 통신 측 정지와 직렬화해 끊어진 링크가 B를 다시 켜지 않게 한다.
    with frame_output_lock(mot):
        try:
            require_physical_motion(mot, sign)
            hal.dir = sign; _drive_dirs[ident] = sign; _last_dirs[ident] = sign
            (mot.forward if sign > 0 else mot.backward)(speed)
            if mot is motB: sync_frame_motion(sign)
        except Exception:
            stop_motor(mot)
            raise


class MotionGuard:
    def __init__(self, mot, hal, timeout=None):
        self.mot, self.hal = mot, hal; self.timeout = MANUAL_TIMEOUT_SECONDS if timeout is None else timeout
        self.done = threading.Event(); self.reason = None; self.thread = None

    def __enter__(self):
        if not SIMULATION:
            self.thread = threading.Thread(target=self.watch, daemon=True); self.thread.start()
        return self

    def watch(self):
        start = last = time.monotonic(); count = self.hal.count
        while not self.done.wait(0.05):
            stamp = time.monotonic()
            try: require_physical_motion(self.mot, self.hal.dir)
            except RuntimeError as exc: self.reason = str(exc)
            if self.hal.count != count: count = self.hal.count; last = stamp
            if stamp-start >= self.timeout: self.reason = '최대 구동 시간 초과'
            elif stamp-last >= STALL_TIMEOUT_SECONDS: self.reason = 'Hall 펄스 미검출'
            if self.reason:
                stop_motor(self.mot); print('\n  모터 정지: ' + self.reason + '. Enter로 확인하세요.'); break

    def __exit__(self, *_):
        self.done.set(); stop_motor(self.mot)
        if self.thread: self.thread.join(timeout=0.5)


def capture_segment(name, mot, hal, sign, speed=None):
    start = hal.count
    try:
        with MotionGuard(mot, hal) as guard:
            drive_motor(mot, hal, sign, MANUAL_SPEED if speed is None else speed); start_monitor(name, hal)
            input('  확인한 끝점에서 Enter로 정지: ')
        if guard.reason: raise RuntimeError(guard.reason)
        wait(REVERSAL_SETTLE_SECONDS)
        delta = hal.count-start
        if delta*sign <= 0:
            raise ValueError('Hall 펄스가 명령 방향과 맞지 않습니다. 센서와 방향 매핑을 확인하세요')
        return abs(delta)
    finally: stop_motor(mot); stop_monitor()


def read_coordinate(prompt, default):
    value = input(f'{prompt} (기본 {default:g}): ').strip()
    return default if not value else number(float(value), '좌표')


def measured_geometry(cfg, key, start, end, pulses):
    base = cfg['axes'][key]; positive_int(pulses, '실측 펄스')
    if not base.minimum <= start < end <= base.maximum: raise ValueError('실측 구간이 코드 허용 범위 밖입니다')
    geo = cfg['axis_cls'](total_pulses=pulses, length_mm=base.length, home_mm=start, min_mm=start, max_mm=end)
    geo.units = base.units
    return geo


def drive_to_target(mot, hal, geo, target_pct, slow_zone=3, slow_speed=0.5, fast_speed=1.0, timeout=None, stall_timeout=None):
    try:
        timeout = MOVE_TIMEOUT_SECONDS if timeout is None else positive(timeout, '이동 제한 시간')
        stall_timeout = STALL_TIMEOUT_SECONDS if stall_timeout is None else positive(stall_timeout, '무펄스 제한 시간')
        validate_params({'slow_zone': slow_zone, 'slow_speed': slow_speed, 'fast_speed': fast_speed})
        number(target_pct, '목표 %', 0, 100)
    except (ValueError, TypeError): stop_motor(mot); raise
    if not geo.count_min <= hal.count <= geo.count_max:
        stop_motor(mot); raise RuntimeError('현재 카운트가 확인한 실측 구간 밖입니다. 다시 기준점을 확인하세요')
    target_pct = geo.clamp_percent(target_pct); target = geo.percent_to_position(target_pct)
    begin = last_change = now(); last_count = hal.count; prev_err = target-geo.count_to_position(hal.count)
    try:
        while True:
            count = hal.count; pos = geo.count_to_position(count); err = target-pos
            if not geo.count_min <= count <= geo.count_max: raise RuntimeError('실측 허용 카운트 범위 초과')
            if geo.target_reached(count, target_pct) or prev_err*err < 0: return pos
            stamp = now()
            if count != last_count: last_count = count; last_change = stamp
            if stamp-begin >= timeout: raise TimeoutError('목표 이동 제한 시간 초과')
            if stamp-last_change >= stall_timeout: raise TimeoutError('Hall 펄스 미검출: 모터/센서/방향을 확인하세요')
            speed = slow_speed if abs(err)/geo.length*100 <= slow_zone else fast_speed
            drive_motor(mot, hal, 1 if err > 0 else -1, speed)
            prev_err = err; wait(0.01)
    finally: stop_motor(mot)


def validate_params(params):
    if not isinstance(params, dict): raise ValueError('position_controller 객체가 필요합니다')
    number(params.get('slow_zone'), 'slow_zone', 0, 100)
    positive(params.get('slow_speed'), 'slow_speed'); number(params['slow_speed'], 'slow_speed', 0, 1)
    number(params.get('fast_speed'), 'fast_speed', params['slow_speed'], 1)
    return params


RESULT_AXES = ('upper', 'frame')
RESULT_MOTION_KEYS = ('height_mm', 'lower_body_height_mm', 'spool_diameter_mm',
                      'pulses_per_rev', 'safety_gap_mm')
RESULT_SOURCE_FILES = ('main.py', 'lower_body.py', 'motion_safety.py', 'motion_config.json')


def _result_pulses(pulses):
    if not isinstance(pulses, dict) or set(pulses) != set(RESULT_AXES):
        raise ValueError('upper/frame 실측값이 모두 필요합니다')
    return {key:positive_int(pulses[key], key+' TOTAL') for key in RESULT_AXES}


def _result_close(actual, expected, name):
    number(actual, name)
    if not math.isclose(actual, expected, rel_tol=1e-9, abs_tol=1e-12):
        raise ValueError(name+': 실측/설정 기록과 일치하지 않습니다')


def _validate_result_snapshot(snapshot):
    if not isinstance(snapshot, dict) or set(snapshot) != {'motion_config', 'axes'}:
        raise ValueError('source_snapshot에는 motion_config/axes 기록이 필요합니다')
    values=snapshot['motion_config']; axes=snapshot['axes']
    if not isinstance(values, dict) or set(values) != set(RESULT_MOTION_KEYS):
        raise ValueError('motion_config 스냅샷에는 다섯 물리값이 필요합니다')
    for key in RESULT_MOTION_KEYS: positive(values[key], key)
    if values['lower_body_height_mm']+2*values['safety_gap_mm'] >= values['height_mm']:
        raise ValueError('스냅샷의 높이가 본체 높이와 안전 간격보다 작습니다')
    if not isinstance(axes, dict) or set(axes) != set(RESULT_AXES):
        raise ValueError('upper/frame 좌표 스냅샷이 필요합니다')
    for key in RESULT_AXES:
        axis=axes[key]
        if not isinstance(axis, dict) or set(axis) != {'units','minimum','maximum','home','length'}:
            raise ValueError(key+': 좌표 스냅샷 형식 오류')
        if axis['units'] != 'mm': raise ValueError('v3 실측 결과의 단위는 mm여야 합니다')
        for name in ('minimum','maximum','home','length'): number(axis[name], key+'.'+name)
        _result_close(axis['length'], values['height_mm'], key+'.length')
        if not 0 <= axis['minimum'] <= axis['home'] <= axis['maximum'] <= axis['length'] or axis['minimum'] >= axis['maximum']:
            raise ValueError(key+': 좌표 스냅샷의 범위/원점 오류')
    return snapshot


def _result_snapshot(cfg):
    snapshot={'motion_config':dict(cfg['motion_values']), 'axes':{}}
    for key in RESULT_AXES:
        geo=cfg['axes'][key]
        snapshot['axes'][key]={name:getattr(geo,name) for name in ('units','minimum','maximum','home','length')}
    return _validate_result_snapshot(snapshot)


def _validate_measurements(measurements, pulses, axes=None):
    pulses=_result_pulses(pulses)
    if not isinstance(measurements, dict) or set(measurements) != set(RESULT_AXES):
        raise ValueError('upper/frame의 원시 실측 기록이 모두 필요합니다')
    for key in RESULT_AXES:
        record=measurements[key]
        fields={'start','end','units','outbound_pulses','return_pulses','units_per_pulse','code_total_pulses'}
        if not isinstance(record, dict) or set(record) != fields:
            raise ValueError(key+': 실측 기록 형식 오류')
        start=number(record['start'],key+'.start'); end=number(record['end'],key+'.end')
        if start < 0 or start >= end: raise ValueError(key+': 실측 구간 오류')
        if record['units'] not in ('mm','%'): raise ValueError(key+': 실측 단위 오류')
        outbound=positive_int(record['outbound_pulses'],key+'.outbound_pulses')
        returned=record['return_pulses']
        if returned is not None and abs(positive_int(returned,key+'.return_pulses')-outbound)/outbound > 0.05:
            raise ValueError(key+': 왕복 오차 5% 초과')
        k=positive(record['units_per_pulse'],key+'.units_per_pulse')
        _result_close(k,(end-start)/outbound,key+'.units_per_pulse')
        total=positive_int(record['code_total_pulses'],key+'.code_total_pulses')
        if total != pulses[key]: raise ValueError(key+': TOTAL 기록 불일치')
        if axes is not None:
            axis=axes[key]
            if record['units'] != axis['units'] or not axis['minimum'] <= start < end <= axis['maximum']:
                raise ValueError(key+': 실측 단위/구간이 설정 범위와 다릅니다')
            expected=positive_int(round((axis['maximum']-axis['minimum'])/k),key+' 환산 TOTAL')
            if total != expected: raise ValueError(key+': 좌표 범위에서 계산한 TOTAL과 다릅니다')
    return measurements


def _result_recommendations(snapshot, measurements, params):
    validate_params(params)
    values=snapshot['motion_config']
    candidates={key:measurements[key]['units_per_pulse']*values['pulses_per_rev']/math.pi for key in RESULT_AXES}
    for key,value in candidates.items(): positive(value,key+' 유효 지름 후보')
    return {'motion_config.json':{'original':dict(values),
                'per_axis_spool_diameter_mm':candidates, 'selected_spool_diameter_mm':None,
                'unmeasured_axes':['lower'], 'requires_shared_geometry_confirmation':True},
            'main.py':{'POSITION_SLOW_ZONE_PERCENT':params['slow_zone'],
                       'POSITION_SLOW_SPEED':params['slow_speed'],'POSITION_FAST_SPEED':params['fast_speed']}}


def result_settings(pulses, params, measurements=None, cfg=None):
    cfg=source_config() if cfg is None else cfg
    snapshot=_result_snapshot(cfg)
    measurements=_measurements if measurements is None else measurements
    _validate_measurements(measurements,pulses,snapshot['axes'])
    return _result_recommendations(snapshot,measurements,params),cfg


def _result_source_status(hashes, cfg, required):
    if not isinstance(hashes, dict) or set(hashes) != set(required):
        raise ValueError('source_sha256 파일 목록 오류')
    for name,digest in hashes.items():
        if not isinstance(digest,str) or len(digest)!=64 or any(ch not in '0123456789abcdef' for ch in digest):
            raise ValueError(name+': SHA-256 형식 오류')
    changed=[name for name in required if hashes[name] != cfg['source_sha256'].get(name)]
    return {'source_matches':not changed, 'changed_sources':changed}


def _result_equal(actual, expected):
    """JSON equality without accepting True as 1 in copied recommendations."""
    if isinstance(expected,dict):
        return (isinstance(actual,dict) and set(actual)==set(expected)
                and all(_result_equal(actual[key],value) for key,value in expected.items()))
    if isinstance(expected,list):
        return (isinstance(actual,list) and len(actual)==len(expected)
                and all(_result_equal(a,b) for a,b in zip(actual,expected)))
    if isinstance(expected,bool): return type(actual) is bool and actual==expected
    if isinstance(expected,(int,float)):
        return type(actual) in (int,float) and math.isfinite(actual) and actual==expected
    return type(actual) is type(expected) and actual==expected


def _validate_v3_result(data,cfg):
    if data.get('total_pulses_role') != 'diagnostic_only':
        raise ValueError('v3 TOTAL은 diagnostic_only 기록이어야 합니다')
    snapshot=_validate_result_snapshot(data.get('source_snapshot'))
    measurements=_validate_measurements(data.get('measurements'),data.get('total_pulses'),snapshot['axes'])
    expected=_result_recommendations(snapshot,measurements,data.get('position_controller'))
    if not _result_equal(data.get('recommendations'),expected):
        raise ValueError('권고값이 설정 스냅샷/실측값/감속 설정과 다릅니다')
    status=_result_source_status(data.get('source_sha256'),cfg,RESULT_SOURCE_FILES)
    # When the original sources still exist, their snapshot must agree too.
    if data['source_sha256']['motion_config.json'] == cfg['source_sha256']['motion_config.json']:
        if snapshot['motion_config'] != cfg['motion_values']:
            raise ValueError('motion_config 스냅샷과 원본 SHA-256 기록이 일치하지 않습니다')
    if status['source_matches'] and snapshot != _result_snapshot(cfg):
        raise ValueError('좌표 스냅샷과 현재 원본 파일이 일치하지 않습니다')
    return dict(status,format_version=3,legacy=False,
                status='current' if status['source_matches'] else 'source_changed',
                automatic_application=False)


def _validate_legacy_result(data,cfg):
    """Inspect old files without converting their Python settings into JSON candidates."""
    if {'recommendations', 'source_snapshot', 'total_pulses_role'} & data.keys():
        raise ValueError('과거 결과 형식에 v3 전용 필드가 포함되어 있습니다')
    pulses=_result_pulses(data.get('total_pulses'))
    params=validate_params(data.get('position_controller'))
    settings=data.get('settings'); axes=None
    if settings is not None:
        if not isinstance(settings,dict) or set(settings)!={'main.py','lower_body.py'}:
            raise ValueError('과거 결과 settings 형식 오류')
        for filename,values in settings.items():
            if not isinstance(values,dict): raise ValueError(filename+': settings 객체가 필요합니다')
            for key,value in values.items():
                if value is not None: number(value,filename+'.'+key)
        main=settings['main.py']
        for key,prefix in [('upper','UPPER'),('frame','FRAME')]:
            if main.get(prefix+'_TOTAL_PULSES') != pulses[key]:
                raise ValueError('과거 결과 TOTAL/settings 불일치')
        for key,param in [('POSITION_SLOW_ZONE_PERCENT','slow_zone'),('POSITION_SLOW_SPEED','slow_speed'),('POSITION_FAST_SPEED','fast_speed')]:
            _result_close(main.get(key),params[param],key)
        if 'REFERENCE_LENGTH_MM' in main:
            length=main['REFERENCE_LENGTH_MM']; units='%' if length is None else 'mm'
            length=100.0 if length is None else positive(length,'REFERENCE_LENGTH_MM')
            maximum=main.get('UPPER_MAX_TRAVEL_MM')
            maximum=length if maximum is None else positive(maximum,'UPPER_MAX_TRAVEL_MM')
            travel=main.get('FRAME_MAX_TRAVEL_MM')
            minimum=0.0 if travel is None else length-positive(travel,'FRAME_MAX_TRAVEL_MM')
            if maximum>length or not 0<=minimum<length: raise ValueError('과거 결과 좌표 범위 오류')
            axes={'upper':{'minimum':0.0,'maximum':maximum,'units':units},
                  'frame':{'minimum':minimum,'maximum':length,'units':units}}
    measurements=data.get('measurements')
    evidence=measurements is not None and measurements != {}
    if evidence:
        _validate_measurements(measurements,pulses,axes)
        if settings is not None:
            for key,prefix in [('upper','UPPER'),('frame','FRAME')]:
                radius=settings['main.py'].get(prefix+'_DRUM_RADIUS_MM')
                if radius is not None:
                    ppr=positive(settings['main.py'].get(prefix+'_PULSES_PER_REV'),prefix+'_PULSES_PER_REV')
                    _result_close(radius,measurements[key]['units_per_pulse']*ppr/(2*math.pi),prefix+'_DRUM_RADIUS_MM')
    hashes=data.get('source_sha256')
    status=({'source_matches':None,'changed_sources':[]} if hashes is None else
            _result_source_status(hashes,cfg,('main.py','lower_body.py')))
    return dict(status,format_version=data.get('version'),legacy=True,status='legacy',
                measurement_evidence=evidence,automatic_application=False,
                note='과거 Python 상수 기반 결과입니다. 현재 motion_config.json 설정 후보가 아니며 v3로 다시 실측해야 합니다.')


def atomic_json(path, data):
    path = pathlib.Path(path); path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(data, indent=2, ensure_ascii=False, allow_nan=False)+'\n'
    fd, tmp = tempfile.mkstemp(prefix=path.name+'.', suffix='.tmp', dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as out: out.write(text); out.flush(); os.fsync(out.fileno())
        os.replace(tmp, path)
    finally:
        with contextlib.suppress(FileNotFoundError): os.unlink(tmp)


def load_results(path):
    def pairs(items):
        result={}
        for key,value in items:
            if key in result: raise ValueError('중복 JSON 키: '+key)
            result[key]=value
        return result
    def invalid_constant(value): raise ValueError('유한하지 않은 JSON 숫자: '+value)
    with open(path, encoding='utf-8-sig') as inp:
        data=json.load(inp,object_pairs_hook=pairs,parse_constant=invalid_constant)
    if not isinstance(data, dict): raise ValueError('캘리브레이션 결과 객체가 필요합니다')
    if 'lab' in data or ('main' in data and 'lower' in data):
        raise ValueError('허니콤 HTML용 blind-calibration.json은 실측 calibration.json과 다른 형식입니다')
    if data.get('format') not in (None, 'iotsbc-calibration'): raise ValueError('지원하지 않는 캘리브레이션 형식')
    version=data.get('version')
    if data.get('format')=='iotsbc-calibration':
        if type(version) is not int or version not in (2,3): raise ValueError('지원하지 않는 실측 결과 버전')
    elif version is not None:
        raise ValueError('버전이 있는 실측 결과에는 format 식별자가 필요합니다')
    cfg=source_config()
    data['validation']=_validate_v3_result(data,cfg) if version==3 else _validate_legacy_result(data,cfg)
    return data


class SimCounter:
    def __init__(self): self.count = 0; self.travel_count = 0; self.dir = 1
    def reset(self): self.count = 0
    def _isr(self): self.count += self.dir; self.travel_count += self.dir


class SimMotor:
    def __init__(self, hal, rate=1000): self.hal = hal; self.rate = rate; self.speed = 0; self.sign = 0; self.rem = 0
    def forward(self, speed): self.speed = speed; self.sign = 1
    def backward(self, speed): self.speed = speed; self.sign = -1
    def stop(self): self.speed = 0
    def advance(self, dt):
        self.rem += self.rate*self.speed*dt
        whole = int(self.rem); self.rem -= whole; self.hal.count += whole*self.sign; self.hal.travel_count += whole*self.sign


def simulate():
    global SIMULATION, _sim_time, motA, halA, motB, halB
    SIMULATION = True; _sim_time = 0; _sim_motors.clear(); _refs.clear(); _drive_dirs.clear(); _last_dirs.clear(); _stopped_at.clear()
    cfg = source_config(); trace = []
    for key in ('upper', 'frame'):
        geo = cfg['axes'][key]
        # 10ms 제어 주기당 최대 한 펄스인 결정론적 모델. 실제 모터의
        # 관성/속도는 재현하지 않으며, 과주행·스톨은 별도 회귀 검사한다.
        hal = SimCounter(); mot = SimMotor(hal, rate=100); _sim_motors.append(mot)
        if key == 'upper': motA, halA = mot, hal
        else: motB, halB = mot, hal
        for fraction in (0.6, 0.2, 1.0, 0.0):
            target = (geo.minimum+(geo.maximum-geo.minimum)*fraction)/geo.length*100
            tuning = cfg['main']
            slow_speed = tuning['POSITION_SLOW_SPEED']
            pos = drive_to_target(mot, hal, geo, target,
                                  slow_zone=tuning['POSITION_SLOW_ZONE_PERCENT'],
                                  slow_speed=slow_speed, fast_speed=tuning['POSITION_FAST_SPEED'],
                                  timeout=geo.total_pulses/(mot.rate*slow_speed)+1)
            trace.append({'axis': key, 'target_percent': target, 'position': pos, 'units': geo.units, 'count': hal.count, 'stopped': mot.speed == 0})
    return {'ok': True, 'hardware_opened': False,
            'model': '100 pulses/s at full PWM, no inertia; control logic only', 'trace': trace}


def check_config(input_path=None):
    cfg = source_config()
    axes = {k: {'mode': g.mode, 'units': g.units, 'minimum': g.minimum, 'maximum': g.maximum,
        'home': g.home, 'units_per_pulse': g.units_per_pulse, 'count_min': g.count_min, 'count_max': g.count_max} for k, g in cfg['axes'].items()}
    data = {'ok': True, 'hardware_opened': False, 'axes': axes,
            'motion_config': cfg['motion_values'], 'config_id': cfg['motion_config'].config_id,
            'physical_collision_enabled': cfg['physical_collision_enabled'], 'source_sha256': cfg['source_sha256']}
    if input_path: data['result'] = load_results(input_path)
    return data


def shutdown():
    actions = [('A', lambda: stop_motor(motA)), ('B', lambda: stop_motor(motB)), ('monitor', stop_monitor)]
    if stby: actions.append(('STBY', stby.off))
    if lower_manual: actions.append(('C', lower_manual.close))
    for name, action in actions:
        try: action()
        except Exception as exc: print(f'종료 정리 실패 ({name}): {exc}', file=sys.stderr)


def cli(argv=None):
    global SOURCE_DIR, CALIB_FILE, LOWER_LEGACY_MODE, MANUAL_SPEED, FRAME_POSITION_MM, INITIALIZE_HOME
    parser = argparse.ArgumentParser(description='허니콤 실측·튜닝·C 수동 제어. --check/--simulate는 하드웨어를 열지 않습니다.')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--check', action='store_true', help='코드 설정/결과 JSON 검사 (GPIO/UART 없음)')
    mode.add_argument('--simulate', action='store_true', help='A/B 도착·반전·끝점 오프라인 검증')
    parser.add_argument('--input', type=pathlib.Path, help='--check로 검사할 실측 calibration.json')
    parser.add_argument('--source-dir', type=pathlib.Path, default=BASE, help='main.py/lower_body.py/motion_safety.py/motion_config.json 폴더')
    parser.add_argument('--output', type=pathlib.Path, default=BASE/'calibration.json', help='실측 결과 저장 경로')
    parser.add_argument('--legacy-lower', action='store_true', help='명시적 구형 Nano 방향 제어')
    parser.add_argument('--initialize-home', action='store_true', help='확인된 물리 홈에서 C 첫 기준 등록 허용')
    parser.add_argument('--frame-position-mm', type=float, help='작업자가 확인한 현재 B 프레임 절대 좌표 [mm]')
    parser.add_argument('--speed', type=float, default=1.0, help='A/B 수동·실측 PWM (0 초과~1)')
    args = parser.parse_args(argv)
    SOURCE_DIR = args.source_dir.resolve(); CALIB_FILE = str(args.output.resolve()); LOWER_LEGACY_MODE = args.legacy_lower
    FRAME_POSITION_MM = args.frame_position_mm; INITIALIZE_HOME = args.initialize_home
    try:
        positive(args.speed, '--speed'); number(args.speed, '--speed', 0, 1); MANUAL_SPEED = args.speed
        if FRAME_POSITION_MM is not None: validate_frame_position(FRAME_POSITION_MM, source_config()['axes']['frame'])
        if args.input and not args.check: parser.error('--input은 --check와 함께 사용하세요')
        if args.check: print(json.dumps(check_config(args.input), ensure_ascii=False, indent=2)); return 0
        if args.simulate: print(json.dumps(simulate(), ensure_ascii=False, indent=2)); return 0
        if SOURCE_DIR != BASE: parser.error('실물 제어는 현재 폴더의 main.py와 함께 실행하세요')
        for sig in (signal.SIGINT, signal.SIGTERM): signal.signal(sig, cleanup)
        try: main()
        finally: shutdown()
        return 0
    except (OSError, ValueError, RuntimeError, TimeoutError, EOFError) as exc:
        print('캘리브레이션 오류: ' + str(exc), file=sys.stderr); return 2


if __name__ == '__main__':
    raise SystemExit(cli())
