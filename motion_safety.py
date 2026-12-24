"""최소 설치 설정과 Pi/Nano 공통 환산·동기화 함수.

사용자가 수정하는 값은 motion_config.json의 다섯 항목뿐이다.
기존 10000은 전체 스트로크 기본 펄스 수이며 PPR로 대체하지 않는다.
"""
import json
import math
import struct

# Pi/Nano 동기화 프레임: 양쪽 본체에 동일하게 내장한다.
SYNC_CMD = 0xC1
SYNC_HEADER = 0xE3
SYNC_VERSION = 1
MAX_SYNC_PAYLOAD = 768


def crc16(data):
    crc = 0xFFFF
    for b in data:
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021 if crc & 0x8000 else crc << 1) & 0xFFFF
    return crc


def pack_sync(msg, down=False):
    data = dict(msg); data['v'] = SYNC_VERSION
    raw = json.dumps(data).encode('utf-8')
    if len(raw) > MAX_SYNC_PAYLOAD: raise ValueError('sync payload too large')
    head = bytes([0xF0, SYNC_CMD]) if down else bytes([SYNC_HEADER])
    frame = head + len(raw).to_bytes(2, 'little') + raw
    return frame + crc16(frame).to_bytes(2, 'little')


def unpack_sync(buf, down=False):
    """Return (message, consumed); zero consumed means a partial frame."""
    head = bytes([0xF0, SYNC_CMD]) if down else bytes([SYNC_HEADER])
    if len(buf) < len(head): return None, 0
    if bytes(buf[:len(head)]) != head: return None, 1
    off = len(head)
    if len(buf) < off + 2: return None, 0
    size = int.from_bytes(buf[off:off + 2], 'little')
    if size > MAX_SYNC_PAYLOAD: return None, 1
    end = off + 2 + size
    if len(buf) < end + 2: return None, 0
    if crc16(buf[:end]) != int.from_bytes(buf[end:end + 2], 'little'): return None, 1
    try:
        msg = json.loads(bytes(buf[off + 2:end]).decode('utf-8'))
        if not isinstance(msg, dict) or type(msg.get('v')) is not int or msg['v'] != SYNC_VERSION: return None, end + 2
        if msg.get('t') not in ('query', 'hello', 'apply', 'ack', 'state'): return None, end + 2
        return msg, end + 2
    except (ValueError, TypeError, UnicodeError):
        return None, end + 2


def geom_id(geo):
    vals = [geo.length, geo.minimum, geo.maximum, geo.home, geo.units_per_pulse]
    raw = geo.units.encode('utf-8') + b'\x00'
    for n in vals: raw += struct.pack('<f', float(n))
    raw += ('/%d/%d' % (geo.count_min, geo.count_max)).encode('ascii')
    val = 2166136261
    for b in raw: val = ((val ^ b) * 16777619) & 0xFFFFFFFF
    return '%08x' % val


def valid_state(data, allow_legacy=False):
    if not isinstance(data, dict): return False
    for key in ('pos', 'limit'):
        val = data.get(key)
        if isinstance(val, bool) or not isinstance(val, (int, float)): return False
        if not math.isfinite(val) or not 0 <= val <= 100: return False
    count = data.get('count')
    if count is None and allow_legacy: pass
    elif isinstance(count, bool) or not isinstance(count, int) or not -(1 << 31) <= count < (1 << 31): return False
    if 'seq' in data and (type(data['seq']) is not int or not 0 <= data['seq'] <= 0xFFFFFFFF): return False
    if 'moving' in data and type(data['moving']) is not bool: return False
    if 'direction' in data and (type(data['direction']) is not int or data['direction'] not in (0, 1, 2)): return False
    if 'fault' in data and not isinstance(data['fault'], str): return False
    if 'collision_limit' in data:
        cap = data['collision_limit']
        if type(cap) not in (int, float) or not math.isfinite(cap) or not 0 <= cap <= 100: return False
    return isinstance(data.get('geom'), str) and bool(data['geom'])


def newer(seq, prev):
    return prev is None or 0 < ((seq - prev) & 0xFFFFFFFF) < 0x80000000

def _number(value, name):
    """잘못된 보정값이 모터 구동까지 전달되지 않도록 유한수만 허용한다."""
    value = float(value)
    if not math.isfinite(value):
        raise ValueError(name + " must be finite")
    return value


class AxisGeometry:
    """한 축의 좌표계와 변환을 보관한다. 모든 길이는 동일한 mm 단위를 사용한다."""

    def __init__(self, total_pulses=10000, length_mm=None, radius_mm=None,
                 pulses_per_rev=None, home_mm=0.0, min_mm=0.0, max_mm=None):
        # 실측값이 없는 경우 100을 기준 길이로 쓰며 단위를 '%'로 명시한다.
        # 이 수치는 가상의 100mm가 아니다. 외부 BLE/XBee의 기존 0~100 좌표다.
        legacy_pulses = _number(total_pulses, "total_pulses")
        if legacy_pulses <= 0 or int(legacy_pulses) != legacy_pulses:
            raise ValueError("total_pulses must be a positive integer")
        self.units = "%" if length_mm is None else "mm"
        self.length = 100.0 if length_mm is None else _number(length_mm, "length_mm")
        if length_mm is None and (home_mm != 0 or min_mm != 0 or max_mm is not None):
            raise ValueError("physical bounds/home require length_mm")
        self.minimum = _number(min_mm, "min_mm")
        self.maximum = self.length if max_mm is None else _number(max_mm, "max_mm")
        self.home = _number(home_mm, "home_mm")
        if not (0 <= self.minimum < self.maximum <= self.length):
            raise ValueError("require 0 <= min_mm < max_mm <= length_mm")
        if not (self.minimum <= self.home <= self.maximum):
            raise ValueError("home_mm must be within the axis bounds")

        if (radius_mm is None) != (pulses_per_rev is None):
            raise ValueError("radius_mm and pulses_per_rev must be set together")
        if radius_mm is not None:
            if length_mm is None:
                raise ValueError("drum geometry requires length_mm")
            radius = _number(radius_mm, "radius_mm")
            ppr = _number(pulses_per_rev, "pulses_per_rev")
            if radius <= 0 or ppr <= 0:
                raise ValueError("radius_mm and pulses_per_rev must be positive")
            # 노션 식: N=P/PPR, Δx=N·2πr. 미리 1펄스당 이동량을 계산하여
            # 인터럽트에서는 정수 카운트만 갱신하고 실수 연산은 제어 루프에서 한다.
            self.units_per_pulse = 2.0 * math.pi * radius / ppr
            self.mode = "drum"
        else:
            # 실측 전체 스트로크 펄스 수로 보정한 선형식. r/PPR을 추정하지 않는다.
            self.units_per_pulse = (self.maximum - self.minimum) / legacy_pulses
            self.mode = "legacy" if length_mm is None else "calibrated"
        if not math.isfinite(self.units_per_pulse) or self.units_per_pulse <= 0:
            raise ValueError("invalid distance per pulse")
        if self.units_per_pulse > self.maximum - self.minimum:
            raise ValueError("one pulse exceeds the axis travel")

        # 홈을 하단(L)에 잡으면 위쪽 이동의 카운트는 음수다. 0으로 고정하여
        # 음수를 버리면 x=x0+N·2πr 식을 구현할 수 없으므로 양쪽 경계를 둔다.
        # 마지막 펄스가 경계를 넘을 수 있어 외측 정수까지 허용하고 좌표를 clip한다.
        self.count_min = int(math.floor((self.minimum - self.home) / self.units_per_pulse))
        self.count_max = int(math.ceil((self.maximum - self.home) / self.units_per_pulse))
        if self.count_min < -(1 << 31) or self.count_max >= (1 << 31):
            raise ValueError('encoder count range exceeds the sync protocol')
        self.total_pulses = self.count_max - self.count_min
        self.min_percent = self.minimum / self.length * 100.0
        self.max_percent = self.maximum / self.length * 100.0

    def count_to_position(self, count):
        """x=clip(x0+P·2πr/PPR, min, max). legacy에서는 같은 식의 단위가 %다."""
        # 카운트가 끝점에 도달하면 정확한 경계값을 반환한다. 예를 들어
        # 10,000×0.0003이 2.9999999999999996으로 계산되면, 카운트는 이미
        # 포화되었는데도 제어기가 3mm에 미도착했다고 판단할 수 있다.
        if count <= self.count_min:
            return self.minimum
        if count >= self.count_max:
            return self.maximum
        return max(self.minimum, min(self.maximum, self.home + count * self.units_per_pulse))

    def count_to_percent(self, count):
        # BLE/XBee는 여전히 정수 %를 사용한다. 내부는 소수 정밀도를 유지한다.
        return self.count_to_position(count) / self.length * 100.0

    def clamp_percent(self, pct):
        return max(self.min_percent, min(self.max_percent, _number(pct, "percent")))

    def percent_to_position(self, pct):
        """%↔mm 왕복 연산에서도 양 끝점의 부동소수점 오차를 제거한다."""
        pct = self.clamp_percent(pct)
        if pct <= self.min_percent:
            return self.minimum
        if pct >= self.max_percent:
            return self.maximum
        return pct / 100.0 * self.length

    def percent_to_count(self, pct):
        """목표/복원용 역변환. 홈 오프셋을 빼고 가장 가까운 펄스로 양자화한다."""
        position = self.percent_to_position(pct)
        # 물리 경계에서는 경계 좌표가 실제로 clip될 수 있는 외측 펄스를 쓴다.
        if position <= self.minimum:
            return self.count_min
        if position >= self.maximum:
            return self.count_max
        count = int(round((position - self.home) / self.units_per_pulse))
        return max(self.count_min, min(self.count_max, count))

    def target_reached(self, count, pct):
        """한 펄스 이내 오차를 도착으로 간주한다. 정수 % 건너뜀에 의한 진동을 막는다."""
        target = self.percent_to_position(pct)
        # 0/100 또는 제한 끝은 한 펄스 앞에서 정지하지 않고 경계까지 이동한다.
        current = self.count_to_position(count)
        if target <= self.minimum:
            return current <= self.minimum
        if target >= self.maximum:
            return current >= self.maximum
        return abs(current - target) <= self.units_per_pulse * (1.0 + 1e-9)

    def direction_allowed(self, count, sign, limit_percent=100):
        """출력 직전의 축 범위 검사. 범위 밖이면 안쪽으로 복귀하는 방향만 허용한다."""
        position = self.count_to_position(count)
        limit = self.percent_to_position(limit_percent)
        if sign > 0:
            return position < limit
        if sign < 0:
            return position > self.minimum
        return False

class MotionConfig:
    """단일층, 세 축의 동일한 감개/회전당 펄스, 줄 직결(1:1) 기준."""
    KEYS = ('height_mm', 'lower_body_height_mm', 'spool_diameter_mm',
            'pulses_per_rev', 'safety_gap_mm')

    def __init__(self, data):
        if not isinstance(data, dict):
            raise ValueError('motion_config.json must contain an object')
        unknown = [key for key in data if key not in self.KEYS and key != '_comment']
        if unknown:
            raise ValueError('unknown motion settings: ' + ', '.join(unknown))
        missing = []
        for key in self.KEYS:
            value = data.get(key)
            if value is None:
                missing.append(key)
            else:
                if isinstance(value, bool) or not isinstance(value, (int, float)):
                    raise ValueError(key + ' must be a number or null')
                value = float(value)
                if not math.isfinite(value) or value <= 0:
                    raise ValueError(key + ' must be positive and finite')
            setattr(self, key, value)
        self.ready = not missing
        self.missing = tuple(missing)
        self.reason = ', '.join(missing)
        if self.ready and self.lower_body_height_mm + 2 * self.safety_gap_mm >= self.height_mm:
            raise ValueError('height_mm must exceed lower_body_height_mm + 2 * safety_gap_mm')
        # Include every physical setting, not just mm/count, in the pairing ID.
        raw = b''
        for key in self.KEYS:
            value = getattr(self, key)
            raw += b'N' if value is None else b'V' + struct.pack('<f', value)
        value = 2166136261
        for byte in raw:
            value = ((value ^ byte) * 16777619) & 0xFFFFFFFF
        self.config_id = '%08x' % value

    @property
    def radius_mm(self):
        return None if self.spool_diameter_mm is None else self.spool_diameter_mm / 2.0

    def axis(self, total_pulses=10000, home_mm=0.0, min_mm=0.0, max_mm=None):
        if not self.ready:
            # Retain the old 10000-count model for display only. Both device
            # controllers independently block all movement until ready.
            return AxisGeometry(total_pulses)
        return AxisGeometry(total_pulses, self.height_mm, self.radius_mm,
                            self.pulses_per_rev, home_mm, min_mm, max_mm)


def load_motion_config(path='motion_config.json'):
    # Windows(cp949), Linux, MicroPython 모두 한글 설명을 같은 UTF-8로 읽는다.
    # encoding= 인자를 지원하지 않는 MicroPython도 있어 binary로 읽는다.
    with open(path, 'rb') as source:
        raw = source.read()
    if raw.startswith(b'\xef\xbb\xbf'):
        raw = raw[3:]
    return MotionConfig(json.loads(raw.decode('utf-8')))
