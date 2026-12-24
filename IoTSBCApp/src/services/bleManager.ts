import { Platform, PermissionsAndroid, Alert, Linking, AppState } from 'react-native';
import { Schedule } from '../types';

// 파이(main.py)가 올리는 블라인드 BLE 서비스. FFE0은 범용 BLE 시리얼 모듈도 쓰는 UUID라
// 연결 뒤 verifyBlindDevice()로 우리 기기인지 한 번 더 확인한다.
const BLIND_SERVICE_UUID = '0000ffe0-0000-1000-8000-00805f9b34fb';
const BLIND_RX_CHARACTERISTIC = '0000ffe1-0000-1000-8000-00805f9b34fb'; // 제어 명령 채널 (앱 → 파이 Write)
// 프리셋 상태 채널. 파이 → 앱(Notify)은 위치+이름+아이콘 전체를 JSON으로
// 청크 전송한다 -- 앱은 연결 직후 MSG_PRESET_REQUEST로 요청해서 받고, 이후
// 리모컨/앱이 프리셋을 저장할 때마다 갱신된 값을 받는다. 앱 → 파이(Write)는
// 프리셋 저장 요청({op:"save"}: 파이가 이동·확인 후 위치+이름+아이콘 저장)과
// 이름/아이콘 동기화(배열)에 쓴다.
// (main.py의 PRESET_CHAR_UUID와 동일)
const PRESET_CHARACTERISTIC = '0000ffe2-0000-1000-8000-00805f9b34fb';
// 파이 → 앱 실시간 위치 채널 (Read + Notify). 기존에는 앱이 자기가 보낸 명령값을
// "이미 도달한 것처럼" 낙관적으로만 표시하고 파이의 실제(모터 인코더 기준) 위치를
// 전혀 받아오지 않았다 — 그래서 이동 중이거나(약 20초 소요) RF 리모컨으로 조작된 경우
// 라즈베리파이 CLI에 찍히는 값과 앱 화면 값이 달라졌다.
// 이 채널로 current_positions(raw)를 실시간으로 받아와 그 차이를 없앤다.
// (main.py의 POSITION_CHAR_UUID와 동일)
const LIVE_POSITION_CHARACTERISTIC = '0000ffe3-0000-1000-8000-00805f9b34fb';
// 앱 → 파이 시간/스케줄 동기화 채널 (Write). main.py의 SCHEDULE_CHAR_UUID와 동일.
// 기존 2-Byte 고정 프로토콜과 달리 가변 길이 JSON을 청크로 나눠 보낸다
// (프레이밍은 MSG_* 상수와 main.py의 on_schedule_write() 참고).
const SCHEDULE_CHARACTERISTIC = '0000ffe4-0000-1000-8000-00805f9b34fb';
// 설치값 채널 (Write + Notify). 창문 높이(mm)를 앱에서 조회/변경한다.
// main.py의 apply_motion_config()로 이어지며, 프레이밍은 아래 MSG_CONFIG_* 참고.
// (BLE_Protocol_Spec.md 3.6절)
const INSTALL_CONFIG_CHARACTERISTIC = '0000ffe5-0000-1000-8000-00805f9b34fb';

// SCHEDULE_CHARACTERISTIC 메시지 타입 (main.py의 MSG_* 상수와 동일한 값)
// 앱 → 파이 (Write)
const MSG_TIME_SYNC = 0x20;    // payload: 4바이트 little-endian epoch(초, UTC)
const MSG_SCHED_START = 0x10;  // payload 없음 -- 새 스케줄 목록 전송 시작
const MSG_SCHED_CHUNK = 0x11;  // payload: JSON 조각(UTF-8 바이트)
const MSG_SCHED_END = 0x12;    // payload 없음 -- 전송 종료, 파이가 조립/파싱
// MSG_SCHED_REQUEST: 앱이 연결 직후(Notify 구독 완료 후) 보내는 요청 -- 받으면
// 파이가 현재 스케줄 전체 목록을 아래 MSG_SCHED_NOTIFY_* 프레이밍으로 응답한다.
const MSG_SCHED_REQUEST = 0x13;

// 파이 → 앱 (Notify). 위 Write 방향과 ⚠️ 반드시 다른 값을 써야 한다 -- BlueZ의
// GATT 서버는 Write를 처리한 뒤 그 값으로 characteristic의 Value를 갱신하는데,
// 이게 PropertiesChanged를 발생시켜서 Notify 구독 중인 클라이언트(=방금 그걸
// 쓴 앱 자신)에게도 그대로 echo된다. Write/Notify가 같은 타입 바이트를
// 재사용하면, 앱이 "자기가 방금 쓴 편집 내용"을 "파이가 보낸 진짜 최신
// 목록"으로 착각해서 처리해버리고, 실제 notify_schedules_updated() 전송과
// 뒤섞여 스케줄이 사라지는 것처럼 보이는 버그의 원인이었다.
const MSG_SCHED_NOTIFY_START = 0x30;
const MSG_SCHED_NOTIFY_CHUNK = 0x31;
const MSG_SCHED_NOTIFY_END = 0x32;

// PRESET_CHARACTERISTIC 메시지 타입 (main.py의 MSG_PRESET_* 상수와 동일한 값).
// 스케줄과 똑같은 이유(이름이 가변 길이 문자열이라 2바이트 고정 명령에 못
// 담음)로 같은 START/CHUNK/END 프레이밍을 그대로 재사용한다. 내용이 배열이면
// 이름/아이콘 동기화, {op:"save"} 객체면 프리셋 저장 요청(requestPresetSave)이다.
// 앱 → 파이 (Write)
const MSG_PRESET_START = 0x50;
const MSG_PRESET_CHUNK = 0x51;
const MSG_PRESET_END = 0x52;
// MSG_PRESET_REQUEST: 앱이 연결 직후(Notify 구독 완료 후) 보내는 요청 -- 받으면
// 파이가 현재 프리셋 전체 목록을 아래 MSG_PRESET_NOTIFY_* 프레이밍으로 응답한다.
const MSG_PRESET_REQUEST = 0x53;
// 파이 → 앱 (Notify). Write 방향과 다른 값을 써야 하는 이유는 위 스케줄
// Notify 주석과 동일(echo 문제).
const MSG_PRESET_NOTIFY_START = 0x60;
const MSG_PRESET_NOTIFY_CHUNK = 0x61;
const MSG_PRESET_NOTIFY_END = 0x62;

// INSTALL_CONFIG_CHARACTERISTIC 메시지 타입.
// 앱 → 파이 (Write)
const MSG_CONFIG_SET_HEIGHT = 0x70; // payload: 창문 높이 mm (uint16 LE)
const MSG_CONFIG_REQUEST = 0x73;    // payload 없음 -- 현재 설치값을 Notify로 보내달라는 요청
// 파이 → 앱 (Notify). Write 방향과 다른 값을 쓰는 이유는 스케줄 Notify 주석과 동일(echo 문제).
// payload: [높이 mm uint16 LE (0=미설정)][허용 최소 높이 mm uint16 LE (0=모름)][상태 1바이트]
const MSG_CONFIG_NOTIFY_STATUS = 0x71;
// 창문 높이 값의 전송 범위 (uint16)
export const WINDOW_HEIGHT_MAX_MM = 0xffff;

// 위치 오차 보정(원점 재설정) -- 같은 설치값 채널 (BLE_Protocol_Spec.md 3.7절)
const MSG_CALIB_ENTER = 0x74;       // 보정 모드 진입
const MSG_CALIB_CANCEL = 0x75;      // 보정 모드 취소
const MSG_CALIB_JOG = 0x76;         // [0x76][축][방향] -- 누르는 동안 반복 전송
const MSG_CALIB_SET_ORIGIN = 0x77;  // 현재 위치를 0,0,0으로 등록
const MSG_CALIB_NOTIFY = 0x72;      // 파이 → 앱: [0x72][요청 타입][보정 모드 0/1][결과]

// 파이로 보내는 스케줄 항목 하나 -- Schedule 타입 중 파이 실행에 필요한 필드만.
// (name/icon 등 표시용 나머지 정보는 앱만 알면 되므로 보내지 않는다)
interface ScheduleSyncItem {
    id: string;
    name: string;
    enabled: boolean;
    time: string;
    days: number[];
    presetId: number;
    revision?: number;
}

// 파이로 보내는 프리셋 이름/아이콘 항목 하나. 위치값은 안 담는다(위 설명 참고).
export interface PresetInfoSyncItem {
    id: number;
    name: string;
    icon: string;
}

// quiet: 자동 재연결 과정에서 생긴 변화(예: 다른 폰이 사용 중이라 연결되자마자 끊김)라
// 사용자 알림을 띄우지 않아도 되는 경우 true.
type ConnectionListener = (isConnected: boolean, quiet?: boolean) => void;

// ── 자동 재연결 ──────────────────────────────────────────────────────
// 예전에는 앱 시작 때 한 번(10초 스캔)만 시도하고 끝났다. 앱이 막 켜져 블루투스
// 상태가 아직 "Unknown"이거나, 파이가 이전 연결을 정리하기 전이라 광고가 꺼져
// 있거나, 파이가 부팅/재시작 중이면 그대로 연결 안 된 채 남았다.
// 안드로이드는 30초 안에 스캔을 5번 넘게 시작하면 한동안 스캔 결과를 조용히 주지
// 않으므로, 스캔 시작 간격이 MIN_SCAN_INTERVAL_MS보다 짧아지지 않게 한다.
const RECONNECT_MIN_DELAY_MS = 5000;
const RECONNECT_MAX_DELAY_MS = 30000;
const RECONNECT_AFTER_DROP_MS = 1000;
const MIN_SCAN_INTERVAL_MS = 8000;
// 앱 시작 직후 블루투스 모듈 상태가 "Unknown"으로 나오는 동안 기다리는 최대 시간
const BLE_READY_WAIT_MS = 5000;
// 연결되자마자 이 시간 안에 끊기면(다른 폰이 사용 중이라 파이가 끊은 경우 등) 알림을 띄우지 않는다
const SHORT_CONNECTION_MS = 5000;
// "다시 연결"을 누른 뒤 이 시간 안에 기기를 찾지 못하면 안내한다(스캔 10초 + 권한/블루투스 확인 여유).
const NOT_FOUND_ALERT_WINDOW_MS = 20000;
// 연결 단계(연결·MTU·서비스 조회·검증) 제한 시간. iOS는 연결 시도 자체에 시간 제한이 없어서
// (Apple CoreBluetooth) 블라인드가 응답하지 않으면 끝없이 기다린다. 정상 연결보다 넉넉하게 잡고,
// 넘으면 취소한 뒤 자동 재연결에 맡긴다.
const CONNECT_TIMEOUT_MS = 15000;

// 제어 명령 대기열(sendCommand). STOP은 대기 중인 명령을 버리고 맨 앞으로 간다.
const CMD_STOP_ID = 0x00;
// 같은 축 명령이 대기 중이면 최신 값으로 합쳐도 되는 위치 명령(상단/프레임/하단/전체)
const COALESCIBLE_POSITION_CMDS = new Set([0x01, 0x02, 0x03, 0x04]);

interface QueuedCommand {
    cmdId: number;
    value: number;
    resolvers: Array<(ok: boolean) => void>;
}

// 파이(main.py)가 들고 있는 프리셋 1개 -- 위치값(앱 저장 요청 또는 리모컨
// CMD_PRESET_SAVE로 저장, 앱 %)과 이름/아이콘 전부 포함한다.
export interface DevicePresetSlot {
    upperPosition: number;
    lowerFramePosition: number;
    lowerBlindPosition: number;
    name: string;
    icon: string;
}

// 슬롯(1~3) → 값. 파이에 위치가 아직 저장된 적 없는 슬롯은 null(이름/아이콘만
// 먼저 와 있어도 위치가 없으면 null로 취급 -- 실행할 좌표가 없는 프리셋이라
// 앱 로컬 기본값을 그대로 쓰는 게 맞다).
export type DevicePresets = Record<number, DevicePresetSlot | null>;

// 파이에서 진행한 프리셋 저장(requestPresetSave)의 상태/결과. 파이는 이 값을
// state.json에 남겨두므로, 저장 도중 연결이 끊겼다가 다시 연결돼도 결과를 알 수 있다.
// - pending: 이동/확인 중 / ok: 위치+이름+아이콘 저장 완료 / failed: reason에 사유
export interface DevicePresetSaveResult {
    req: number;
    status: 'pending' | 'ok' | 'failed';
    reason: string;
}

// 슬롯(1~3) → 마지막 저장 요청의 상태. 위치 저장 여부(DevicePresets)와 별개라
// 위치가 한 번도 저장되지 않은 슬롯도 실패 결과는 가질 수 있다.
export type DevicePresetSaveResults = Record<number, DevicePresetSaveResult | null>;

// 앱 → 파이 프리셋 저장 요청 하나. 위치는 앱 %(0~100 정수).
export interface PresetSaveRequest {
    req: number;
    slot: number;
    upperPosition: number;
    lowerFramePosition: number;
    lowerBlindPosition: number;
    name: string;
    icon: string;
}

type PresetDataListener = (presets: DevicePresets, saveResults: DevicePresetSaveResults) => void;

// 파이가 실시간으로 보고하는 실제 위치(raw, main.py의 current_positions와 동일 기준).
export interface DeviceLivePosition {
    upperPosition: number;
    lowerFramePosition: number;
    lowerBlindPosition: number;
}

type LivePositionListener = (position: DeviceLivePosition) => void;

// 파이(state.json)에 저장된 스케줄 전체 목록. 스케줄의 진짜 주체는 파이라,
// 앱은 연결 시점에 이걸 받아 자기 로컬 목록을 덮어쓴다.
type ScheduleDataListener = (schedules: Schedule[]) => void;

// 파이가 Notify로 알려주는 설치값 상태.
// - ok: 정상 / unset: 미설정 / rejected: 직전 변경을 검증에서 거부 / error: 직전 변경 적용 실패
//   (rejected/error일 때 heightMm은 변경 전 값 그대로다)
export type InstallConfigStatus = 'ok' | 'unset' | 'rejected' | 'error';

export interface DeviceInstallConfig {
    heightMm: number | null;       // null = 파이에 창문 높이가 아직 없음
    minAllowedMm: number | null;   // 입력 가능한 최소 높이(이상). null = 파이가 알려주지 않음
    safetyGapMm: number | null;    // 상단 블라인드-하단 본체 안전거리. null = 미입력/구버전 파이
    status: InstallConfigStatus;
}

type InstallConfigListener = (config: DeviceInstallConfig) => void;

// 보정 축 = 기존 위치 명령 ID와 같음 (0x01 상단 / 0x02 하단 프레임 / 0x03 하단 블라인드)
export type CalibrationAxis = 1 | 2 | 3;
// 0 = 정지, 1 = UP, 2 = DOWN (기존 방향 명령 값과 같음)
export type CalibrationDirection = 0 | 1 | 2;
export type CalibrationResult = 'ok' | 'not_ready' | 'origin_failed' | 'not_active';

export interface CalibrationEvent {
    op: 'enter' | 'cancel' | 'jog' | 'set_origin' | 'other';
    active: boolean;
    result: CalibrationResult;
}

type CalibrationListener = (event: CalibrationEvent) => void;

function parseCalibrationPayload(payload: ArrayLike<number>): CalibrationEvent | null {
    if (payload.length < 3) return null;
    const opByte = payload[0];
    const op: CalibrationEvent['op'] =
        opByte === MSG_CALIB_ENTER ? 'enter'
            : opByte === MSG_CALIB_CANCEL ? 'cancel'
                : opByte === MSG_CALIB_JOG ? 'jog'
                    : opByte === MSG_CALIB_SET_ORIGIN ? 'set_origin' : 'other';
    const code = payload[2];
    const result: CalibrationResult =
        code === 0 ? 'ok' : code === 1 ? 'not_ready' : code === 2 ? 'origin_failed' : 'not_active';
    return { op, active: payload[1] === 1, result };
}

// MSG_CONFIG_NOTIFY_STATUS payload 디코더 (타입 바이트 제외 5바이트)
function parseInstallConfigPayload(payload: ArrayLike<number>): DeviceInstallConfig | null {
    if (payload.length < 5) return null;
    const height = (payload[0] ?? 0) | ((payload[1] ?? 0) << 8);
    const minAllowed = (payload[2] ?? 0) | ((payload[3] ?? 0) << 8);
    const code = payload[4];
    const status: InstallConfigStatus =
        code === 0 ? 'ok' : code === 1 ? 'unset' : code === 2 ? 'rejected' : 'error';
    return {
        heightMm: height > 0 ? height : null,
        minAllowedMm: minAllowed > 0 ? minAllowed : null,
        // v3.5에서 뒤에 덧붙인 2바이트. 구버전 파이는 보내지 않는다.
        safetyGapMm: payload.length >= 7 && (payload[5] | (payload[6] << 8)) > 0
            ? (payload[5] | (payload[6] << 8)) : null,
        status,
    };
}

// main.py의 encode_presets_payload()와 짝을 이루는 디코더. JSON 배열(UTF-8) --
// 슬롯마다 saved가 true일 때만 위치/이름/아이콘을 채우고, false면 null로 둬서
// 앱이 로컬 기본값(이름/아이콘/위치)을 그대로 쓰게 한다. 저장 상태(saveResult)는
// saved와 상관없이 따로 모은다.
function parsePresetPayload(bytes: ArrayLike<number>): { presets: DevicePresets; saveResults: DevicePresetSaveResults } {
    const result: DevicePresets = { 1: null, 2: null, 3: null };
    const saveResults: DevicePresetSaveResults = { 1: null, 2: null, 3: null };
    const json = utf8BytesToString(bytes);
    if (!json) return { presets: result, saveResults };

    try {
        const items = JSON.parse(json);
        if (!Array.isArray(items)) return { presets: result, saveResults };

        for (const item of items) {
            const slot = Number(item?.id);
            if (slot !== 1 && slot !== 2 && slot !== 3) continue;
            const sr = item?.saveResult;
            if (sr && typeof sr.req === 'number'
                && (sr.status === 'pending' || sr.status === 'ok' || sr.status === 'failed')) {
                saveResults[slot] = {
                    req: sr.req,
                    status: sr.status,
                    reason: typeof sr.reason === 'string' ? sr.reason : '',
                };
            }
            if (!item?.saved) continue;

            result[slot] = {
                upperPosition: Math.max(0, Math.min(100, Number(item.upperPosition) || 0)),
                lowerFramePosition: Math.max(0, Math.min(100, Number(item.lowerFramePosition) || 0)),
                lowerBlindPosition: Math.max(0, Math.min(100, Number(item.lowerBlindPosition) || 0)),
                name: typeof item.name === 'string' ? item.name : '',
                icon: typeof item.icon === 'string' ? item.icon : '',
            };
        }
    } catch (e) {
        console.warn('[BLE] 프리셋 페이로드 파싱 실패:', e);
    }

    return { presets: result, saveResults };
}

// PresetInfoSyncItem[] → 파이가 이해하는 JSON 바이트 배열 (이름/아이콘 동기화 전용)
function encodePresetInfoSyncPayload(items: PresetInfoSyncItem[]): number[] {
    return utf8Bytes(JSON.stringify(items));
}

// main.py의 encode_position_payload()와 짝을 이루는 디코더.
// 3바이트 = [상단(raw), 하단프레임, 하단블라인드]
function parseLivePositionPayload(bytes: ArrayLike<number>): DeviceLivePosition {
    return {
        upperPosition: Math.max(0, Math.min(100, bytes[0] ?? 0)),
        lowerFramePosition: Math.max(0, Math.min(100, bytes[1] ?? 0)),
        lowerBlindPosition: Math.max(0, Math.min(100, bytes[2] ?? 0)),
    };
}

// react-native-ble-plx의 characteristic.value(Base64) → 바이트 배열
function base64ToBytes(base64: string): number[] {
    const binary = atob(base64);
    const bytes: number[] = new Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

// 문자열 → UTF-8 바이트 배열. RN/Hermes 환경에 따라 TextEncoder가 없을 수 있어
// 직접 구현한다 (스케줄 이름에 한글이 들어갈 수 있으므로 멀티바이트 처리 필요).
function utf8Bytes(str: string): number[] {
    const bytes: number[] = [];
    for (let i = 0; i < str.length; i++) {
        let code = str.codePointAt(i)!;
        if (code > 0xffff) i++; // 서로게이트 페어(이모지 등) 처리 시 인덱스 한 칸 더 전진

        if (code < 0x80) {
            bytes.push(code);
        } else if (code < 0x800) {
            bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
        } else if (code < 0x10000) {
            bytes.push(
                0xe0 | (code >> 12),
                0x80 | ((code >> 6) & 0x3f),
                0x80 | (code & 0x3f)
            );
        } else {
            bytes.push(
                0xf0 | (code >> 18),
                0x80 | ((code >> 12) & 0x3f),
                0x80 | ((code >> 6) & 0x3f),
                0x80 | (code & 0x3f)
            );
        }
    }
    return bytes;
}

// UTF-8 바이트 배열 → 문자열. utf8Bytes()의 역변환 (파이가 Read/Notify로
// 보내주는 스케줄 JSON에 한글 이름이 들어있을 수 있어 멀티바이트 처리 필요).
function utf8BytesToString(bytes: ArrayLike<number>): string {
    let result = '';
    let i = 0;
    while (i < bytes.length) {
        const b1 = bytes[i++];
        if (b1 < 0x80) {
            result += String.fromCharCode(b1);
        } else if (b1 < 0xe0) {
            const b2 = bytes[i++];
            result += String.fromCharCode(((b1 & 0x1f) << 6) | (b2 & 0x3f));
        } else if (b1 < 0xf0) {
            const b2 = bytes[i++];
            const b3 = bytes[i++];
            result += String.fromCharCode(((b1 & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f));
        } else {
            const b2 = bytes[i++];
            const b3 = bytes[i++];
            const b4 = bytes[i++];
            let codePoint = ((b1 & 0x07) << 18) | ((b2 & 0x3f) << 12) | ((b3 & 0x3f) << 6) | (b4 & 0x3f);
            codePoint -= 0x10000;
            result += String.fromCharCode(0xd800 + (codePoint >> 10), 0xdc00 + (codePoint & 0x3ff));
        }
    }
    return result;
}

// 파이가 SCHEDULE_CHARACTERISTIC의 Read/Notify로 보내주는 JSON을 Schedule[]로
// 디코딩한다. main.py의 encode_schedules_payload()와 짝을 이룬다. 실행 기록
// (lastRunAt)은 파이만 관리하고 보내주지 않는다.
function parseSchedulesPayload(bytes: ArrayLike<number>): Schedule[] {
    const json = utf8BytesToString(bytes);
    if (!json) return [];
    const items = JSON.parse(json);
    if (!Array.isArray(items)) return [];
    return items.map((item: any) => ({
        id: String(item.id ?? ''),
        name: item.name ?? '',
        enabled: !!item.enabled,
        time: item.time ?? '00:00',
        days: Array.isArray(item.days) ? item.days : [],
        presetId: item.presetId,
    })).filter((s: Schedule) => s.id);
}

// Schedule[] → 파이가 이해하는 최소 필드만 담은 JSON 바이트 배열
function encodeScheduleSyncPayload(schedules: Schedule[]): number[] {
    const minimal: ScheduleSyncItem[] = schedules.map((s) => ({
        id: s.id,
        name: s.name,
        enabled: s.enabled,
        time: s.time,
        days: s.days,
        presetId: s.presetId,
        // 앱에서 바꾼 예약에만 붙어 있다(BlindContext의 추가/편집/켜기·끄기). 없으면 보내지
        // 않는다 -- 파이는 revision이 없는 항목은 저장된 상태를 그대로 둔다. 끝난 1회성
        // 예약을 다시 켤 때 이 값이 있어야 파이가 "다시 켬"으로 알아본다.
        ...(s.revision !== undefined ? { revision: s.revision } : {}),
    }));
    return utf8Bytes(JSON.stringify(minimal));
}

// 시간 동기화 패킷: [MSG_TIME_SYNC, epoch 4바이트(little-endian)]
function encodeTimeSyncPacket(): number[] {
    const epochSeconds = Math.floor(Date.now() / 1000);

    // 이 폰의 UTC 오프셋(분). 예: 한국(KST, UTC+9)이면 +540.
    // getTimezoneOffset()은 부호가 반대라서(KST는 -540) 뒤집어준다.
    // 파이가 스케줄의 "HH:MM"을 파이 OS의 시스템 타임존이 아니라 이 값
    // 기준으로 해석하게 하기 위함 -- 파이 OS 타임존 설정이 틀려도(흔히
    // 초기 상태로 UTC로 남아있는 경우가 많다) 스케줄이 이 폰의 실제
    // 벽시계 기준으로 정확히 맞도록.
    const utcOffsetMinutes = -new Date().getTimezoneOffset();
    const offsetUnsigned = utcOffsetMinutes < 0 ? utcOffsetMinutes + 0x10000 : utcOffsetMinutes;

    return [
        MSG_TIME_SYNC,
        epochSeconds & 0xff,
        (epochSeconds >>> 8) & 0xff,
        (epochSeconds >>> 16) & 0xff,
        (epochSeconds >>> 24) & 0xff,
        offsetUnsigned & 0xff,
        (offsetUnsigned >>> 8) & 0xff,
    ];
}

// 스케줄 JSON 바이트를 SCHEDULE_CHARACTERISTIC 청크 프레임(START/CHUNK.../END)으로 분할
const SCHEDULE_SYNC_CHUNK_SIZE = 18; // 기본 BLE ATT MTU(23바이트)에서 여유를 둔 청크 크기

function buildScheduleSyncFrames(jsonBytes: number[]): number[][] {
    const totalLen = jsonBytes.length;
    if (totalLen > 0xffff) {
        // 2바이트로 표현 가능한 최대치(약 65KB)를 넘는 경우 -- 스케줄이 극단적으로
        // 많지 않은 한 발생하지 않는다. 조용히 잘못된 길이를 보내는 대신 눈에 띄게 경고.
        console.warn(`[BLE] 스케줄 JSON이 너무 큼(${totalLen}바이트) -- 길이 헤더(uint16) 범위를 초과함`);
    }
    // START payload: 전체 JSON 바이트 길이(uint16, little-endian).
    // 파이는 END 시점에 실제로 조립된 바이트 수와 이 값을 비교해, 두 동기화가
    // 겹쳐서(interleave) 버퍼가 섞이는 등의 손상을 "파싱 실패"로만 우연히 걸러지는
    // 게 아니라 명시적으로 감지해 버릴 수 있다.
    const frames: number[][] = [[
        MSG_SCHED_START,
        totalLen & 0xff,
        (totalLen >>> 8) & 0xff,
    ]];
    for (let i = 0; i < jsonBytes.length; i += SCHEDULE_SYNC_CHUNK_SIZE) {
        frames.push([MSG_SCHED_CHUNK, ...jsonBytes.slice(i, i + SCHEDULE_SYNC_CHUNK_SIZE)]);
    }
    frames.push([MSG_SCHED_END]);
    return frames;
}

// 프리셋 이름/아이콘 JSON 바이트를 PRESET_CHARACTERISTIC 청크 프레임으로 분할
// (스케줄과 동일한 패턴, 청크 크기도 동일하게 맞춘다).
const PRESET_SYNC_CHUNK_SIZE = 18;

function buildPresetSyncFrames(jsonBytes: number[]): number[][] {
    const totalLen = jsonBytes.length;
    const frames: number[][] = [[
        MSG_PRESET_START,
        totalLen & 0xff,
        (totalLen >>> 8) & 0xff,
    ]];
    for (let i = 0; i < jsonBytes.length; i += PRESET_SYNC_CHUNK_SIZE) {
        frames.push([MSG_PRESET_CHUNK, ...jsonBytes.slice(i, i + PRESET_SYNC_CHUNK_SIZE)]);
    }
    frames.push([MSG_PRESET_END]);
    return frames;
}

// ==========================================
// 웹용 Mock BLE Manager (웹에서는 BLE 미지원)
// ==========================================
class MockBluetoothDataManager {
    private connectionListeners: ConnectionListener[] = [];
    private presetDataListeners: PresetDataListener[] = [];
    private livePositionListeners: LivePositionListener[] = [];
    private scheduleDataListeners: ScheduleDataListener[] = [];
    private installConfigListeners: InstallConfigListener[] = [];
    private calibrationListeners: CalibrationListener[] = [];

    constructor() {
        console.log('[BLE Mock] 웹 환경 - Mock BLE Manager 사용');
    }

    async connectToDevice(deviceNameOrId: string = "IoTSBC", _options: { auto?: boolean; notifyIfNotFound?: boolean } = {}): Promise<void> {
        console.log(`[BLE Mock] 웹에서는 BLE 연결을 지원하지 않습니다. (타겟: ${deviceNameOrId})`);
        this.notifyConnectionState(false);
    }

    setAutoReconnect(_enabled: boolean, _target: string = 'IoTSBC') { }

    disconnect() {
        console.log('[BLE Mock] 연결 해제 (Mock)');
        this.notifyConnectionState(false);
    }

    // 웹 Mock에는 실제 연결된 기기가 없음
    getConnectedDevice(): { name: string | null; id: string | null } | null {
        return null;
    }

    async sendCommand(cmdId: number, value: number = 0): Promise<boolean> {
        console.log(`[BLE Mock 🚀 TX] (Mock) [0x${cmdId.toString(16).padStart(2, '0')}, 0x${value.toString(16).padStart(2, '0')}] (cmd=${cmdId}, val=${value})`);
        return true;
    }

    // 웹 Mock에는 실제 파이가 없으므로 로그만 남기고 성공한 것처럼 반환한다.
    // (BlindContext가 플랫폼 분기 없이 동일한 API를 호출할 수 있도록 형태만 맞춰준다)
    async syncTimeToDevice(): Promise<boolean> {
        console.log('[BLE Mock] 🕒 시간 동기화 (Mock, 실제 전송 없음)');
        return true;
    }

    async syncSchedulesToDevice(schedules: any[]): Promise<boolean> {
        console.log(`[BLE Mock] 📤 스케줄 동기화 (Mock, 실제 전송 없음): ${schedules.length}개`);
        return true;
    }

    async syncPresetInfoToDevice(items: PresetInfoSyncItem[]): Promise<boolean> {
        console.log(`[BLE Mock] 📤 프리셋 이름/아이콘 동기화 (Mock, 실제 전송 없음): ${items.length}개`);
        return true;
    }

    // 웹 Mock에는 파이가 없으므로 저장 요청을 보낼 수 없다.
    async requestPresetSave(_request: PresetSaveRequest): Promise<boolean> {
        return false;
    }

    addConnectionListener(listener: ConnectionListener) {
        this.connectionListeners.push(listener);
    }

    removeConnectionListener(listener: ConnectionListener) {
        this.connectionListeners = this.connectionListeners.filter(l => l !== listener);
    }

    // 웹 Mock에는 실제 파이가 없으므로 프리셋 동기화는 항상 빈 상태.
    // (BlindContext가 플랫폼 분기 없이 동일한 API를 호출할 수 있도록 형태만 맞춰준다)
    async readDevicePresets(): Promise<DevicePresets | null> {
        return null;
    }

    addPresetDataListener(listener: PresetDataListener) {
        this.presetDataListeners.push(listener);
    }

    removePresetDataListener(listener: PresetDataListener) {
        this.presetDataListeners = this.presetDataListeners.filter(l => l !== listener);
    }

    // 웹 Mock에는 실제 파이가 없으므로 실시간 위치 동기화도 항상 없음.
    async readDeviceLivePosition(): Promise<DeviceLivePosition | null> {
        return null;
    }

    addLivePositionListener(listener: LivePositionListener) {
        this.livePositionListeners.push(listener);
    }

    removeLivePositionListener(listener: LivePositionListener) {
        this.livePositionListeners = this.livePositionListeners.filter(l => l !== listener);
    }

    // 웹 Mock에는 실제 파이가 없으므로 스케줄도 항상 빈 상태 (앱 로컬 목록을 그대로 사용).
    async readDeviceSchedules(): Promise<void> {}

    addScheduleDataListener(listener: ScheduleDataListener) {
        this.scheduleDataListeners.push(listener);
    }

    removeScheduleDataListener(listener: ScheduleDataListener) {
        this.scheduleDataListeners = this.scheduleDataListeners.filter(l => l !== listener);
    }

    // 웹 Mock에는 실제 파이가 없으므로 설치값도 조회/변경할 수 없다.
    async requestInstallConfig(): Promise<void> {}

    async setWindowHeight(heightMm: number): Promise<boolean> {
        console.log(`[BLE Mock] 📤 창문 높이 변경 (Mock, 실제 전송 없음): ${heightMm}mm`);
        return false;
    }

    addInstallConfigListener(listener: InstallConfigListener) {
        this.installConfigListeners.push(listener);
    }

    removeInstallConfigListener(listener: InstallConfigListener) {
        this.installConfigListeners = this.installConfigListeners.filter(l => l !== listener);
    }

    // 웹 Mock에는 실제 파이가 없으므로 위치 오차 보정도 할 수 없다.
    async enterCalibration(): Promise<boolean> { return false; }
    async cancelCalibration(): Promise<boolean> { return false; }
    async calibrationJog(axis: CalibrationAxis, direction: CalibrationDirection): Promise<boolean> { return false; }
    async setCalibrationOrigin(): Promise<boolean> { return false; }

    addCalibrationListener(listener: CalibrationListener) {
        this.calibrationListeners.push(listener);
    }

    removeCalibrationListener(listener: CalibrationListener) {
        this.calibrationListeners = this.calibrationListeners.filter(l => l !== listener);
    }

    private notifyConnectionState(isConnected: boolean, quiet: boolean = false) {
        this.connectionListeners.forEach(listener => listener(isConnected, quiet));
    }
}

// ==========================================
// 네이티브용 실제 BLE Manager
// ==========================================
class BluetoothDataManager {
    private manager: any;
    private connectedDevice: any | null = null;
    // 스캔~연결 시도 중 connectToDevice가 중복 호출(자동연결 + 수동 버튼 클릭 등)되는 걸 막는 잠금 플래그
    private isBusy: boolean = false;
    // 설정의 "자동 연결"이 켜져 있으면 연결될 때까지, 그리고 끊긴 뒤에도 다시 시도한다.
    private autoReconnectEnabled: boolean = false;
    // 사용자가 "연결 해제"를 누르면 "다시 연결"을 누르기 전까지 자동으로 붙지 않는다.
    private userDisconnected: boolean = false;
    private reconnectTarget: string = 'IoTSBC';
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private reconnectDelayMs: number = RECONNECT_MIN_DELAY_MS;
    private lastScanStartedAt: number = 0;
    private connectedAt: number = 0;
    // 사용자가 "다시 연결"을 눌렀을 때만 "기기를 찾지 못함" 안내를 띄운다. 이미 자동 연결
    // 시도가 진행 중이라 이번 호출이 무시돼도 그 시도의 결과로 안내할 수 있게 시각으로 기억한다.
    private notFoundAlertUntil: number = 0;
    private watchersStarted: boolean = false;
    // SCHEDULE_CHARACTERISTIC으로 나가는 전송(시간 동기화 1프레임 또는 스케줄
    // START~END 시퀀스)을 서로 겹치지 않게 한 번에 하나씩만 실행되도록 직렬화하는 큐.
    // 이게 없으면 "연결 직후 동기화"와 "스케줄 편집/스케줄 실행에 따른 재동기화"가
    // 우연히 동시에 실행될 때 두 전송의 청크가 파이 쪽 조립 버퍼에서 서로 섞여
    // ("스케줄 동기화 파싱 실패") 손상될 수 있다.
    private scheduleChannelQueue: Promise<void> = Promise.resolve();
    // PRESET_CHARACTERISTIC으로 나가는 전송(이름/아이콘 동기화, 목록 요청)을
    // 직렬화하는 큐. 스케줄 채널과 같은 이유로 필요하다.
    private presetChannelQueue: Promise<void> = Promise.resolve();
    // 제어 명령(CMD 채널) 대기열 -- sendCommand() 주석 참고.
    private commandQueue: QueuedCommand[] = [];
    private commandSending: boolean = false;

    private connectionListeners: ConnectionListener[] = [];
    private presetDataListeners: PresetDataListener[] = [];
    private livePositionListeners: LivePositionListener[] = [];
    private scheduleDataListeners: ScheduleDataListener[] = [];
    // 프리셋 Notify 구독을 끊을 때 쓰는 핸들 (연결 종료 시 정리)
    private presetMonitorSubscription: { remove: () => void } | null = null;
    // 실시간 위치 Notify 구독을 끊을 때 쓰는 핸들 (연결 종료 시 정리)
    private livePositionMonitorSubscription: { remove: () => void } | null = null;
    // 스케줄 Notify 구독을 끊을 때 쓰는 핸들 (연결 종료 시 정리)
    private scheduleMonitorSubscription: { remove: () => void } | null = null;
    // 파이가 청크로 나눠 보내는 스케줄 Notify(START~END)를 조립 중인 버퍼.
    // main.py의 _schedule_sync_buffer/_schedule_sync_expected_len과 대응.
    private scheduleNotifyBuffer: number[] = [];
    private scheduleNotifyExpectedLen: number | null = null;
    // 현재 조립 중인 전송의 일련번호(START에서 받음).
    private scheduleNotifySeq: number | null = null;
    // 마지막으로 실제 반영한(=UI에 적용한) 전송의 일련번호. 연결 직후의
    // MSG_SCHED_REQUEST 응답과 그 직후 편집으로 인한 응답처럼 두 전송이
    // 거의 동시에 나가면 도착 순서가 뒤바뀔 수 있는데, 이 값보다 작거나
    // 같은(=더 오래된) 전송은 늦게 도착해도 무시해서 최신 값이 옛날 값에
    // 덮어써지는 걸 막는다.
    private lastAppliedScheduleSeq: number = -1;
    // 파이가 청크로 나눠 보내는 프리셋 Notify(START~END)를 조립 중인 버퍼.
    // 스케줄 쪽과 동일한 패턴(main.py의 _preset_sync_buffer/_preset_notify_seq와 대응).
    private presetNotifyBuffer: number[] = [];
    private presetNotifyExpectedLen: number | null = null;
    private presetNotifySeq: number | null = null;
    private lastAppliedPresetSeq: number = -1;
    private installConfigListeners: InstallConfigListener[] = [];
    // 설치값 Notify 구독을 끊을 때 쓰는 핸들 (연결 종료 시 정리)
    private installConfigMonitorSubscription: { remove: () => void } | null = null;
    private calibrationListeners: CalibrationListener[] = [];
    // 보정 이동(누르는 동안 반복) 쓰기가 아직 끝나지 않았으면 다음 반복분은 건너뛴다
    // (쓰기가 밀려 쌓이면 손을 뗀 뒤에도 이동 명령이 늦게 도착할 수 있다).
    private calibrationJogInFlight: Promise<boolean> | null = null;

    constructor() {
        // 동적 import로 네이티브 전용 모듈 로드
        const { BleManager } = require('react-native-ble-plx');
        this.manager = new BleManager();
    }

    // 안드로이드 블루투스 통신 권한 (Android 12+)
    async requestPermissions(): Promise<boolean> {
        if (Platform.OS === 'android') {
            const apiLevel = parseInt(Platform.Version.toString(), 10);

            if (apiLevel < 31) {
                const granted = await PermissionsAndroid.request(
                    PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
                    {
                        title: 'Location Permission',
                        message: 'Bluetooth Low Energy requires Location',
                        buttonNeutral: 'Ask Me Later',
                        buttonNegative: 'Cancel',
                        buttonPositive: 'OK',
                    }
                );
                return granted === PermissionsAndroid.RESULTS.GRANTED;
            } else {
                // app.json의 react-native-ble-plx 플러그인에 neverForLocation: true를
                // 설정해뒀기 때문에(AndroidManifest.xml의 BLUETOOTH_SCAN에
                // usesPermissionFlags="neverForLocation" 부여), API 31+에서는
                // 위치 권한 없이도 BLE 스캔이 허용된다. 여기서 위치 권한을 같이
                // 요청하면 앱이 위치를 쓰는 것처럼 사용자에게 불필요한 권한 요청
                // 팝업이 뜨므로 요청 목록에서 뺀다.
                const result = await PermissionsAndroid.requestMultiple([
                    PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
                    PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
                ]);

                return (
                    result['android.permission.BLUETOOTH_CONNECT'] === PermissionsAndroid.RESULTS.GRANTED &&
                    result['android.permission.BLUETOOTH_SCAN'] === PermissionsAndroid.RESULTS.GRANTED
                );
            }
        }
        return true; // iOS는 Info.plist 처리가 대신함
    }

    // BLE 상태 체크 및 연결 스캔
    // ── 자동 재연결 ──────────────────────────────────────────────────
    // 설정의 "자동 연결" 값에 맞춰 자동 재연결을 켜고 끈다.
    setAutoReconnect(enabled: boolean, target: string = 'IoTSBC') {
        this.autoReconnectEnabled = enabled;
        this.reconnectTarget = target;
        if (!enabled) {
            this.clearReconnectTimer();
            return;
        }
        this.startReconnectWatchers();
    }

    private startReconnectWatchers() {
        if (this.watchersStarted) return;
        this.watchersStarted = true;
        // 블루투스를 켜면 기다리지 않고 바로 다시 시도한다.
        this.manager.onStateChange((state: string) => {
            if (state === 'PoweredOn') this.reconnectSoon(true);
        }, false);
        // 앱이 다시 화면에 나오면(백그라운드 복귀, 설정에서 권한 허용 후 복귀 등) 바로 다시 시도한다.
        AppState.addEventListener('change', (state) => {
            if (state === 'active') this.reconnectSoon(true);
        });
    }

    private clearReconnectTimer() {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
    }

    private shouldAutoReconnect(): boolean {
        return this.autoReconnectEnabled && !this.userDisconnected && !this.connectedDevice;
    }

    // immediate: 블루투스 켜짐/앱 복귀처럼 지금 바로 시도할 이유가 있을 때 (대기 간격도 초기화)
    private reconnectSoon(immediate: boolean) {
        if (!this.shouldAutoReconnect()) return;
        if (immediate) this.reconnectDelayMs = RECONNECT_MIN_DELAY_MS;
        this.scheduleReconnect(immediate ? 0 : RECONNECT_AFTER_DROP_MS);
    }

    private scheduleReconnect(delayMs: number) {
        if (!this.shouldAutoReconnect()) return;
        this.clearReconnectTimer();
        // 직전 스캔 시작 후 MIN_SCAN_INTERVAL_MS가 안 지났으면 그만큼 미룬다(안드로이드 스캔 제한).
        const sinceScan = Date.now() - this.lastScanStartedAt;
        const wait = Math.max(delayMs, MIN_SCAN_INTERVAL_MS - sinceScan, 0);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            // 진행 중인 시도가 있으면 그 결과(실패 시 onAttemptFailed)가 다음 시도를 예약한다.
            if (!this.shouldAutoReconnect() || this.isBusy) return;
            console.log('[BLE] 🔁 자동 재연결 시도');
            this.connectToDevice(this.reconnectTarget, { auto: true });
        }, wait);
    }

    // 연결 시도가 실패로 끝났을 때 다음 자동 시도를 예약한다 (간격은 점점 늘린다).
    private onAttemptFailed() {
        if (!this.shouldAutoReconnect()) return;
        const delay = this.reconnectDelayMs;
        this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, RECONNECT_MAX_DELAY_MS);
        console.log(`[BLE] ${Math.round(delay / 1000)}초 뒤 다시 연결을 시도합니다.`);
        this.scheduleReconnect(delay);
    }

    // 앱 시작 직후에는 BleManager 상태가 잠깐 "Unknown"/"Resetting"으로 나온다. 그때 바로
    // "블루투스 꺼짐"으로 판단하면 자동 연결이 그대로 끝나므로, 확정된 상태가 올 때까지 기다린다.
    private waitForPoweredOn(timeoutMs: number): Promise<string> {
        return new Promise((resolve) => {
            let done = false;
            let subscription: { remove: () => void } | null = null;
            const settle = (state: string) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                subscription?.remove();
                resolve(state);
            };
            const timer = setTimeout(async () => {
                try {
                    settle(await this.manager.state());
                } catch {
                    settle('Unknown');
                }
            }, timeoutMs);
            const sub = this.manager.onStateChange((state: string) => {
                if (state === 'PoweredOn' || state === 'PoweredOff'
                    || state === 'Unauthorized' || state === 'Unsupported') {
                    settle(state);
                }
            }, true);
            // emitCurrentState(true)로 콜백이 등록 도중 바로 불려 이미 끝났을 수 있다.
            if (done) sub.remove();
            else subscription = sub;
        });
    }

    // 권한 확인만 한다(팝업 없음). 자동 재시도마다 권한 창이 반복해서 뜨지 않게 한다.
    private async hasPermissions(): Promise<boolean> {
        if (Platform.OS !== 'android') return true;
        const apiLevel = parseInt(Platform.Version.toString(), 10);
        if (apiLevel < 31) {
            return PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION);
        }
        const [scan, connect] = await Promise.all([
            PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN),
            PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT),
        ]);
        return scan && connect;
    }

    // options.auto: 자동 재연결이 부른 시도. 안내 창/권한 팝업을 띄우지 않는다.
    async connectToDevice(deviceNameOrId: string = "IoTSBC", options: { auto?: boolean; notifyIfNotFound?: boolean } = {}): Promise<void> {
        const auto = options.auto === true;
        if (options.notifyIfNotFound) this.notFoundAlertUntil = Date.now() + NOT_FOUND_ALERT_WINDOW_MS;
        if (!auto) {
            // 사용자가 직접(또는 앱 시작 시) 연결을 요청하면 "연결 해제" 상태를 풀고 대기 간격을 초기화한다.
            this.userDisconnected = false;
            this.reconnectDelayMs = RECONNECT_MIN_DELAY_MS;
            this.clearReconnectTimer();
        }
        if (this.isBusy) {
            console.warn('[BLE] 이미 스캔/연결이 진행 중이라 이번 호출은 무시합니다 (중복 호출 방지).');
            return;
        }
        this.isBusy = true;
        const releaseBusy = () => { this.isBusy = false; };

        // ⚠️ 앱 최초 설치 직후 권한을 막 허용한 시점에는 네이티브 BLE 모듈이 아직
        // OS 블루투스 어댑터에 완전히 바인딩되지 않아, requestPermissions()나
        // manager.state() 호출이 예외를 던지는 경우가 있다(기기/타이밍에 따라
        // 재현 확률이 다름 — 삼성 기기에서 특히 자주 관찰됨). try/catch가 없으면
        // isBusy 락이 영원히 풀리지 않아 그 이후 모든 연결 시도가 조용히 무시된다.
        try {
            const hasPermission = auto ? await this.hasPermissions() : await this.requestPermissions();
            if (!hasPermission) {
                console.error('[BLE] 통신용 위치/블루투스 권한이 없습니다.');
                // 권한이 없으면 주기적으로 다시 시도해도 소용없다. 설정에서 허용하고
                // 앱으로 돌아오면(AppState active) 그때 다시 시도한다.
                releaseBusy();
                if (auto) return;
                // 사용자가 실수로/의도적으로 권한을 거부하면 아무 안내 없이 연결만
                // 계속 실패했었다. 설정 화면으로 바로 이동할 수 있게 안내한다.
                Alert.alert(
                    '권한이 필요합니다',
                    '이 앱은 블루투스로만 블라인드를 제어합니다. 블루투스 권한(일부 기기는 위치 권한 포함)을 허용하지 않으면 앱을 사용할 수 없습니다. 설정에서 권한을 허용해주세요.',
                    [
                        { text: '취소', style: 'cancel' },
                        { text: '설정으로 이동', onPress: () => Linking.openSettings() },
                    ]
                );
                return;
            }

            const stateCheck = await this.waitForPoweredOn(BLE_READY_WAIT_MS);
            if (stateCheck !== 'PoweredOn') {
                console.error(`[BLE] 블루투스를 사용할 수 없습니다 (상태: ${stateCheck}).`);
                releaseBusy();
                // 확실히 꺼져 있으면 블루투스가 켜질 때(onStateChange) 바로 다시 시도한다.
                // 상태를 아직 모르면 일반 재시도 간격으로 다시 시도한다.
                if (stateCheck !== 'PoweredOff' && stateCheck !== 'Unauthorized') this.onAttemptFailed();
                // 자동 시도이거나, 아직 상태를 확정하지 못한 경우(꺼졌다고 단정할 수 없음)는 안내 창을 띄우지 않는다.
                if (auto || (stateCheck !== 'PoweredOff' && stateCheck !== 'Unauthorized')) return;
                // 권한과 마찬가지로 블루투스 자체가 꺼져 있으면 이 앱은 아무것도
                // 할 수 없다. 조용히 실패하는 대신 켜달라고 명확히 안내한다.
                Alert.alert(
                    '블루투스가 꺼져 있습니다',
                    '이 앱은 블루투스로만 블라인드를 제어합니다. 블루투스를 켜지 않으면 앱을 사용할 수 없습니다. 블루투스를 켠 뒤 다시 시도해주세요.',
                    [{ text: '확인' }]
                );
                return;
            }

            // 스캔 제한 시간. 후보 기기가 블라인드가 아니라서 다시 스캔하는 경우에도
            // 전체 연결 시도가 이 시간을 넘지 않도록 시작 시각 기준으로 계산한다.
            const SCAN_TIMEOUT_MS = 10000;
            const deadline = Date.now() + SCAN_TIMEOUT_MS;
            // 이번 연결 시도 동안 "IoTSBC 블라인드가 아님"으로 확인된 기기 id.
            // 연결 후 검증(verifyBlindDevice)에서 탈락한 기기를 다시 고르지 않게 한다.
            const rejectedIds = new Set<string>();
            // 후보 기기에 연결/검증하는 중인지. 이 동안 스캔 타임아웃이 와도 결과를 기다린다.
            let connecting = false;
            // 이번 연결 시도가 끝났는지(성공/실패/타임아웃). 끝난 뒤의 콜백은 무시한다.
            let finished = false;
            let scanTimer: ReturnType<typeof setTimeout> | null = null;
            const finish = (connected: boolean = false) => {
                if (finished) return;
                finished = true;
                if (scanTimer) clearTimeout(scanTimer);
                this.manager.stopDeviceScan();
                releaseBusy();
                if (!connected) this.onAttemptFailed();
            };

            const startScan = () => {
                // 같은 스캔 세션에서 동일 기기가 스캔 콜백에 여러 번 잡혀서
                // connect()가 중복 호출되는 것을 막는 플래그
                let deviceFound = false;

                console.log(`[BLE] 🔍 스캔 시작... 연결 타겟: ${deviceNameOrId}`);
                this.lastScanStartedAt = Date.now();
                this.manager.startDeviceScan(null, null, (error: any, device: any) => {
                    if (error) {
                        console.error('[BLE] 스캔 에러:', error);
                        finish();
                        return;
                    }
                    if (!device || deviceFound || finished || rejectedIds.has(device.id)) return;

                    // ⚠️ iOS/안드로이드 차이 주의
                    // 안드로이드는 광고 패킷의 기기 이름이 device.name 에 채워지지만,
                    // iOS(CoreBluetooth)는 device.name 이 null 로 오고 광고에 실린 이름이
                    // device.localName 에만 담겨오는 경우가 많다. 예전처럼 device.name 만
                    // 비교하면 iOS에서는 IoTSBC를 영원히 못 찾아 스캔 타임아웃이 난다.
                    // (device.id 도 iOS에서는 MAC이 아니라 기기마다 다른 UUID라 이름 대신 쓸 수 없다.)
                    // 그래서 name / localName 둘 다 보고, 이름이 아예 안 실려오는 경우까지
                    // 대비해 광고에 포함된 서비스 UUID(FFE0)로도 매칭한다.
                    const candidateNames: string[] = [device.name, device.localName].filter(Boolean);
                    const target = deviceNameOrId.toLowerCase();

                    const matchedByName = candidateNames.some((n) => n.toLowerCase() === target);
                    const matchedById = device.id === deviceNameOrId;
                    const matchedByService =
                        Array.isArray(device.serviceUUIDs) &&
                        device.serviceUUIDs.some((u: string) => {
                            const uuid = String(u).toLowerCase();
                            // iOS는 짧은 형태('ffe0'), 안드로이드는 긴 형태로 돌려주는 경우가 있어 둘 다 허용
                            return uuid === BLIND_SERVICE_UUID.toLowerCase() || uuid === 'ffe0';
                        });

                    // ⚠️ FFE0/FFE1은 HM-10·HC-08 같은 범용 BLE 시리얼 모듈의 기본 UUID라
                    // 주변의 다른 기기도 광고할 수 있다. 그래서 광고에 이름(localName)이
                    // 실려 있는데 IoTSBC가 아니면, FFE0을 광고하더라도 후보에서 뺀다.
                    // (FFE0 매칭은 광고에 이름이 아예 없을 때만 쓰는 대비책.)
                    // device.name 은 여기서 보지 않는다: iOS는 예전에 연결했던 기기의 GAP
                    // 이름(파이의 경우 호스트명)을 캐시해 device.name 으로 돌려줄 수 있어서,
                    // 그걸로 거르면 진짜 IoTSBC를 놓칠 수 있다.
                    // 최종 확인은 연결 후 verifyBlindDevice()에서 한 번 더 한다.
                    const advertisedName: string | null = device.localName ?? null;
                    const advertisedOtherName =
                        advertisedName !== null && advertisedName.toLowerCase() !== target;

                    if (matchedByName || matchedById || (matchedByService && !advertisedOtherName)) {
                        deviceFound = true;
                        connecting = true;
                        console.log(
                            `[BLE] 💡 기기 발견됨: name=${device.name} localName=${device.localName} id=${device.id}`
                        );
                        this.manager.stopDeviceScan();
                        // ⚠️ iOS에서는 stopDeviceScan() 직후 바로 device.connect()를 호출하면
                        // "Operation was cancelled"(errorCode 2)로 즉시 취소되는 경우가 있다.
                        // 스캔 중지가 실제로 반영될 시간을 잠깐 준 뒤 연결을 시도한다.
                        setTimeout(async () => {
                            const result = await this.connect(device, auto);
                            connecting = false;
                            if (finished) return;
                            // 연결 성공 또는 연결 자체의 오류는 예전과 같이 여기서 끝낸다.
                            if (result !== 'not_blind') {
                                finish(result === 'connected');
                                return;
                            }
                            // 블라인드가 아닌 기기였으면 제외하고, 시간이 남았으면 다시 찾는다.
                            rejectedIds.add(device.id);
                            if (Date.now() >= deadline) {
                                console.log('[BLE] ⏰ 스캔 시간 초과, 기기를 찾지 못함');
                                this.reportDeviceNotFound();
                                this.notifyConnectionState(false);
                                finish();
                                return;
                            }
                            console.log('[BLE] 블라인드 기기가 아니라서 제외하고 다시 스캔합니다.');
                            startScan();
                        }, 300);
                    }
                });
            };

            startScan();

            // 제한 시간이 지나면 스캔 자동 종료.
            // 후보 기기에 연결/검증하는 중이면 그 결과를 기다린다(위 setTimeout 안에서 마무리).
            scanTimer = setTimeout(() => {
                if (finished || connecting) return;
                console.log('[BLE] ⏰ 스캔 시간 초과, 기기를 찾지 못함');
                this.reportDeviceNotFound();
                this.notifyConnectionState(false);
                finish();
            }, SCAN_TIMEOUT_MS);
        } catch (error) {
            console.error('[BLE] 권한/블루투스 상태 확인 중 오류 발생 (재시도 가능하도록 락 해제):', error);
            this.manager.stopDeviceScan();
            releaseBusy();
            this.onAttemptFailed();
        }
    }

    // 사용자가 "다시 연결"을 누른 뒤 기기를 찾지 못했을 때 한 번만 안내한다.
    // 파이는 휴대폰 한 대가 연결되면 광고를 꺼서 다른 휴대폰은 기기를 아예 찾지 못한다.
    // 그래서 "꺼져 있음/멀리 있음"과 "다른 휴대폰이 사용 중"을 구분할 수 없어 둘 다 안내한다.
    private reportDeviceNotFound() {
        if (Date.now() > this.notFoundAlertUntil) return;
        this.notFoundAlertUntil = 0;
        Alert.alert(
            '블라인드를 찾지 못했어요',
            '다른 휴대폰이 이미 연결되어 있다면, 그 휴대폰에서 연결을 해제한 뒤 다시 시도해주세요.\n\n블라인드 전원이 켜져 있는지, 가까이 있는지도 확인해주세요.',
            [{ text: '확인' }]
        );
    }

    // 반환값: 'connected'  = IoTSBC 연결 및 검증 완료
    //         'not_blind'  = 연결은 됐지만 IoTSBC 블라인드가 아니라서 끊음 (다른 기기 다시 찾기)
    //         'error'      = 연결 과정 자체가 실패함
    private async connect(device: any, auto: boolean = false): Promise<'connected' | 'not_blind' | 'error'> {
        // 연결·서비스 조회·검증이 CONNECT_TIMEOUT_MS 안에 끝나지 않으면 연결 시도를 취소하고
        // 실패로 처리한다(이후 자동 재연결). 이게 없으면 블라인드가 응답하지 않는 동안
        // 연결 중(isBusy) 상태가 풀리지 않아 '다시 연결'도 무시된다.
        let timer: ReturnType<typeof setTimeout> | undefined = undefined;
        let timedOut = false;
        const establishing = this.establishConnection(device);
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                timedOut = true;
                reject(new Error(`연결이 ${CONNECT_TIMEOUT_MS / 1000}초 안에 끝나지 않음`));
            }, CONNECT_TIMEOUT_MS);
        });
        try {
            const connectedDevice = await Promise.race([establishing, timeout]);
            clearTimeout(timer);
            if (!connectedDevice) return 'not_blind';

            this.connectedDevice = connectedDevice;
            this.connectedAt = Date.now();
            this.clearReconnectTimer();

            console.log('[BLE] ✅ 서비스 파악 완료');
            this.notFoundAlertUntil = 0;
            this.notifyConnectionState(true, auto);

            // 연결 끊김 모니터링
            this.connectedDevice.onDisconnected((error: any, disconnectedDevice: any) => {
                console.log('[BLE] ❌ 기기 연결 끊어짐');
                // 연결되자마자 끊긴 경우(다른 폰이 사용 중이라 파이가 끊음 등)는 알림 없이 조용히 재시도한다.
                const shortLived = Date.now() - this.connectedAt < SHORT_CONNECTION_MS;
                this.connectedDevice = null;
                this.dropQueuedCommands();
                this.presetMonitorSubscription?.remove();
                this.presetMonitorSubscription = null;
                this.livePositionMonitorSubscription?.remove();
                this.livePositionMonitorSubscription = null;
                this.scheduleMonitorSubscription?.remove();
                this.scheduleMonitorSubscription = null;
                this.installConfigMonitorSubscription?.remove();
                this.installConfigMonitorSubscription = null;
                this.notifyConnectionState(false, shortLived);
                // 사용자가 "연결 해제"로 끊은 게 아니면 다시 연결한다(파이 재시작, 거리 이탈 등).
                // 연결되자마자 끊긴 경우는 실패로 보고 간격을 늘린다(계속 짧은 간격으로 붙었다 끊기지 않게).
                if (shortLived) {
                    this.onAttemptFailed();
                } else {
                    this.reconnectDelayMs = RECONNECT_MIN_DELAY_MS;
                    this.reconnectSoon(false);
                }
            });

            // ⚠️ 순서 중요: Notify 구독(startPresetMonitoring)을 먼저 해야
            // 그 다음 요청(readDevicePresets)에 대한 파이의 응답을 놓치지
            // 않는다(스케줄 채널과 동일한 이유).
            this.startPresetMonitoring();
            this.readDevicePresets();

            // 파이의 실시간 실제 위치를 한 번 읽어오고, 이후 변화가 있을 때마다
            // 오는 Notify를 구독한다. 이 채널이 아직 없는(구버전) 파이에 연결된
            // 경우에도 실패가 전체 연결 성공 판정에 영향을 주면 안 되므로, 위
            // 프리셋 채널과 마찬가지로 여기서 자체적으로 실패를 삼킨다
            // (readDeviceLivePosition/startLivePositionMonitoring 내부에서 처리).
            this.readDeviceLivePosition();
            this.startLivePositionMonitoring();

            // 파이(state.json)에 저장된 스케줄 전체 목록을 받아와 로컬 목록을
            // 덮어쓰고, 이후 바뀔 때마다 오는 Notify도 계속 구독한다. 스케줄의
            // 진짜 주체는 파이라 -- 예전처럼 앱이 들고 있던 로컬 목록을 파이로
            // 밀어붙이지 않는다(여러 명이 각자 폰으로 접속하는 경우, 마지막에
            // 연결한 사람의 로컬 값이 남의 편집을 덮어써버리는 문제가 있었다).
            // ⚠️ 순서 중요: Notify 구독(startScheduleMonitoring)을 먼저 해야
            // 그 다음 요청(readDeviceSchedules)에 대한 파이의 응답을 놓치지
            // 않는다. 반대로 하면 파이가 응답을 보내는 시점에 앱이 아직
            // 구독 전이라 Notify가 그냥 유실될 수 있다.
            this.startScheduleMonitoring();
            this.readDeviceSchedules();

            // 설치값(창문 높이). 구독 먼저, 요청은 그 다음(프리셋/스케줄과 같은 이유).
            // 이 채널이 없는 구버전 파이면 조용히 실패하고, 앱은 설치값을 "모름"으로 둔다
            // (미설정으로 착각해 입력창을 띄우지 않도록).
            this.startInstallConfigMonitoring();
            this.requestInstallConfig();

            return 'connected';
        } catch (error) {
            clearTimeout(timer);
            if (timedOut) {
                console.warn('[BLE] ⏰ 연결 시간 초과 → 연결 시도 취소');
                this.manager.cancelDeviceConnection(device.id).catch(() => {});
                // 취소와 거의 동시에 연결이 끝나 버린 경우에도 그 연결을 끊는다.
                establishing.then(
                    (late) => { late?.cancelConnection().catch(() => {}); },
                    () => {},
                );
            }
            console.error('[BLE] 연결 실패:', error);
            this.notifyConnectionState(false);
            return 'error';
        }
    }

    // 연결 → (안드로이드) MTU 협상 → 서비스 조회 → IoTSBC 블라인드인지 검증.
    // 블라인드가 아니면 연결을 끊고 null을 돌려준다. 시간 제한은 호출하는 connect()가 건다.
    private async establishConnection(device: any): Promise<any | null> {
        console.log('[BLE] 연결 시도 중...');
        const connectedDevice = await device.connect();
        console.log('[BLE] 기기 연결됨. 서비스 및 특성 파악 중...');

        // ⚠️ MTU 협상 (Android 전용, iOS는 자동으로 큰 MTU를 씀). 기본 MTU(23바이트,
        // 실사용 20바이트)로는 스케줄 JSON 같은 긴 값이 Notify로 올 때 중간에 잘린다.
        // Read는 BlueZ/OS가 자동으로 나눠 보내주지만 Notify는 그런 재조립이 없어서,
        // MTU를 키우지 않으면 스케줄이 여러 개거나 이름이 길 때 깨진 JSON을 받아
        // JSON.parse()가 예외를 던지는 원인이 됐다(그 예외를 콜백 안에서 못 잡으면
        // 앱이 통째로 죽는다). 실패해도 조용히 넘어간다 -- 그래도 20바이트 안에
        // 들어가는 짧은 데이터(시간 동기화, 프리셋/위치)는 기존처럼 문제없이 동작한다.
        if (Platform.OS === 'android') {
            try {
                await connectedDevice.requestMTU(247);
                console.log('[BLE] MTU 협상 완료');
            } catch (mtuError) {
                console.warn('[BLE] MTU 협상 실패 (기본 MTU로 진행):', mtuError);
            }
        }

        await connectedDevice.discoverAllServicesAndCharacteristics();

        // ⚠️ 연결한 기기가 정말 IoTSBC 블라인드인지 확인한 뒤에만 "연결됨"으로 처리한다.
        // FFE0 서비스는 범용 BLE 시리얼 모듈도 갖고 있어서, 서비스 조회가 성공했다는
        // 것만으로는 우리 기기라고 볼 수 없다. 검증에 실패하면 연결을 끊고 호출한 쪽에서
        // 그 기기를 제외한 채 다시 스캔한다.
        if (!(await this.verifyBlindDevice(connectedDevice))) {
            console.warn(`[BLE] ⚠️ IoTSBC 블라인드 기기가 아님(필수 특성 없음) → 연결 해제: id=${device.id}`);
            try {
                await connectedDevice.cancelConnection();
            } catch (cancelError) {
                console.warn('[BLE] 검증 실패 기기 연결 해제 중 오류:', cancelError);
            }
            return null;
        }

        return connectedDevice;
    }

    // 연결된 기기가 IoTSBC 블라인드인지 확인한다.
    // 파이(main.py)는 FFE0 서비스 안에 명령(FFE1)·프리셋(FFE2)·실시간 위치(FFE3)·
    // 스케줄(FFE4) 특성을 올린다. HM-10 같은 범용 모듈은 보통 FFE1 하나뿐이라,
    // 명령 채널(FFE1)과 스케줄 채널(FFE4)이 둘 다 있을 때만 우리 기기로 본다.
    // (FFE3는 구버전 파이에 없을 수 있어서 검증 조건에서 뺀다.)
    private async verifyBlindDevice(device: any): Promise<boolean> {
        try {
            const characteristics: any[] = await device.characteristicsForService(BLIND_SERVICE_UUID);
            const uuids = characteristics.map((c: any) => String(c.uuid).toLowerCase());
            const required = [BLIND_RX_CHARACTERISTIC, SCHEDULE_CHARACTERISTIC];
            return required.every((u) => uuids.includes(u.toLowerCase()));
        } catch (error) {
            // FFE0 서비스 자체가 없으면 여기서 예외가 난다 → 블라인드 아님
            return false;
        }
    }

    // 통신 종료
    disconnect() {
        // 사용자가 직접 끊었으면 "다시 연결"을 누르기 전까지 자동으로 다시 붙지 않는다.
        this.userDisconnected = true;
        this.clearReconnectTimer();
        if (this.connectedDevice) {
            this.manager.cancelDeviceConnection(this.connectedDevice.id);
            this.connectedDevice = null;
            this.dropQueuedCommands();
            this.presetMonitorSubscription?.remove();
            this.presetMonitorSubscription = null;
            this.livePositionMonitorSubscription?.remove();
            this.livePositionMonitorSubscription = null;
            this.scheduleMonitorSubscription?.remove();
            this.scheduleMonitorSubscription = null;
            this.installConfigMonitorSubscription?.remove();
            this.installConfigMonitorSubscription = null;
            this.notifyConnectionState(false);
            console.log('[BLE] 사용자에 의해 연결 해제됨');
        }
    }

    // 현재 연결된 실제 기기의 이름/ID (설정 화면의 "기기 정보"에서 사용)
    getConnectedDevice(): { name: string | null; id: string | null } | null {
        if (!this.connectedDevice) return null;
        return {
            name: this.connectedDevice.name ?? null,
            id: this.connectedDevice.id ?? null,
        };
    }

    // 하드웨어로 2-Byte 바이너리 패킷 전송 (Write)
    // cmdId: 0x00=정지, 0x01=상단, 0x02=하단틀, 0x03=하단롤
    // value: 0~100 (모터 목표 위치 %)
    //
    // 명령은 앱 쪽 대기열에서 하나씩 보낸다(응답 받는 쓰기라 어차피 BLE 라이브러리
    // 안에서 한 줄로 처리된다). ▲▼ 버튼을 꾹 누르면 100ms마다, 밀어내기가 겹치면
    // 한 번에 2~3개씩 명령이 생기는데, 전송이 그 속도를 못 따라가면 대기가 쌓여
    // 손을 뗀 뒤에도 한동안 움직일 수 있다. 그래서
    // - 위치 명령(0x01~0x04)은 같은 축 명령이 아직 대기 중이면 값만 최신으로 바꾼다
    //   (대기열 순서는 유지). 중간 값은 어차피 곧바로 다음 값으로 덮어써질 목표다.
    // - 방향/토글/프리셋 실행 등은 합치지 않는다(두 번 누른 건 두 번 보내야 뜻이 맞다).
    // - STOP은 대기 중인 명령을 전부 버리고 맨 앞에 넣는다(이미 대기 중인 STOP이 있으면
    //   그 하나로 합친다) -- STOP 뒤에 예전 위치 명령이 따라 나가면 다시 움직이기
    //   때문이다.
    // 반환값: 실제로 보낸 쓰기의 성공 여부(합쳐진 명령은 최종 값의 결과, 버려진 명령은 false).
    sendCommand(cmdId: number, value: number = 0): Promise<boolean> {
        if (!this.connectedDevice) {
            console.warn('[BLE] 기기가 연결되어 있지 않아 명령을 보낼 수 없습니다.');
            return Promise.resolve(false);
        }

        return new Promise<boolean>((resolve) => {
            if (cmdId === CMD_STOP_ID) {
                // 이미 대기 중인 STOP이 있으면 새로 넣지 않고 그 결과를 같이 받는다 -- 새 STOP이
                // 기존 STOP을 밀어내 실패(false)로 끝내면, 정지를 연달아 누를 때 앱이 전송
                // 실패로 잘못 판단한다(BlindContext.stopAll은 실패하면 재전송·경고한다).
                const pendingStop = this.commandQueue.find((item) => item.cmdId === CMD_STOP_ID);
                this.dropQueuedCommands(pendingStop);
                if (pendingStop) {
                    pendingStop.resolvers.push(resolve);
                } else {
                    this.commandQueue.unshift({ cmdId, value, resolvers: [resolve] });
                }
            } else {
                // 뒤에서부터 찾되, 합칠 수 없는 명령(방향/프리셋 등)을 만나면 멈춘다 --
                // 그 앞의 위치 명령과 합치면 두 명령의 순서가 뒤바뀌기 때문이다.
                let queued: QueuedCommand | undefined;
                if (COALESCIBLE_POSITION_CMDS.has(cmdId)) {
                    for (let i = this.commandQueue.length - 1; i >= 0; i--) {
                        const item = this.commandQueue[i];
                        if (!COALESCIBLE_POSITION_CMDS.has(item.cmdId)) break;
                        if (item.cmdId === cmdId) {
                            queued = item;
                            break;
                        }
                    }
                }
                if (queued) {
                    queued.value = value;
                    queued.resolvers.push(resolve);
                } else {
                    this.commandQueue.push({ cmdId, value, resolvers: [resolve] });
                }
            }
            this.pumpCommandQueue();
        });
    }

    // 대기 중(아직 안 보낸) 명령을 모두 버린다(keep으로 준 명령 하나만 남김).
    // 이미 전송 중인 쓰기는 그대로 끝난다.
    private dropQueuedCommands(keep?: QueuedCommand) {
        const dropped = this.commandQueue.filter((item) => item !== keep);
        this.commandQueue = keep ? [keep] : [];
        if (dropped.length > 0) {
            console.log(`[BLE] 대기 중 명령 ${dropped.length}개 취소`);
        }
        dropped.forEach((item) => item.resolvers.forEach((resolve) => resolve(false)));
    }

    private async pumpCommandQueue() {
        if (this.commandSending) return;
        this.commandSending = true;
        try {
            while (this.commandQueue.length > 0) {
                const item = this.commandQueue.shift()!;
                const ok = await this.writeCommand(item.cmdId, item.value);
                item.resolvers.forEach((resolve) => resolve(ok));
            }
        } finally {
            this.commandSending = false;
        }
    }

    private async writeCommand(cmdId: number, value: number): Promise<boolean> {
        if (!this.connectedDevice) return false;

        try {
            // 2-Byte 고정 바이너리 패킷 조립
            const packet = new Uint8Array([cmdId, value]);

            // Uint8Array → Base64 문자열 변환 (react-native-ble-plx 요구사항)
            const base64Data = this.uint8ArrayToBase64(packet);

            await this.connectedDevice.writeCharacteristicWithResponseForService(
                BLIND_SERVICE_UUID,
                BLIND_RX_CHARACTERISTIC,
                base64Data
            );

            console.log(`[BLE 🚀 TX] 전송 완료: [0x${cmdId.toString(16).padStart(2, '0')}, 0x${value.toString(16).padStart(2, '0')}] (cmd=${cmdId}, val=${value})`);
            return true;
        } catch (error) {
            console.error('[BLE] 명령어 전송 실패:', error);
            return false;
        }
    }

    // Uint8Array를 Base64 문자열로 변환하는 유틸리티
    private uint8ArrayToBase64(bytes: Uint8Array): string {
        let binary = '';
        for (let i = 0; i < bytes.length; i++) {
            binary += String.fromCharCode(bytes[i]);
        }
        return btoa(binary);
    }

    // SCHEDULE_CHARACTERISTIC으로 프레임 하나(타입 바이트 + payload)를 전송.
    // 실패해도 예외를 던지지 않는다 -- 이 채널이 없는 구버전 파이에 연결된
    // 경우에도 나머지 기능(제어/프리셋/위치)은 정상 동작해야 하기 때문이다.
    private async writeScheduleChar(bytes: number[]): Promise<boolean> {
        if (!this.connectedDevice) return false;

        try {
            const base64Data = this.uint8ArrayToBase64(new Uint8Array(bytes));
            await this.connectedDevice.writeCharacteristicWithResponseForService(
                BLIND_SERVICE_UUID,
                SCHEDULE_CHARACTERISTIC,
                base64Data
            );
            return true;
        } catch (error) {
            console.warn('[BLE] 시간/스케줄 채널 쓰기 실패 (구버전 파이일 수 있음):', error);
            return false;
        }
    }

    // scheduleChannelQueue에 작업을 이어붙여 직렬 실행시키는 헬퍼.
    // task 하나가 끝나야 다음 task가 시작되므로, 시간 동기화 전송과 스케줄
    // START~END 시퀀스가 절대 서로 끼어들지 않는다(이전 큐가 실패했더라도
    // 다음 작업은 정상적으로 이어서 실행된다).
    private runOnScheduleChannel<T>(task: () => Promise<T>): Promise<T> {
        const result = this.scheduleChannelQueue.then(task, task);
        this.scheduleChannelQueue = result.then(
            () => undefined,
            () => undefined
        );
        return result;
    }

    // 현재 시각(epoch초)을 파이로 보낸다. 파이는 RTC가 없어 이 신호를 받기
    // 전까지 스케줄을 절대 실행하지 않으므로, 연결될 때마다 반드시 호출해야 한다.
    async syncTimeToDevice(): Promise<boolean> {
        return this.runOnScheduleChannel(async () => {
            const ok = await this.writeScheduleChar(encodeTimeSyncPacket());
            if (ok) {
                console.log('[BLE] 🕒 파이로 시간 동기화 전송 완료');
            }
            return ok;
        });
    }

    // 전체 스케줄 목록을 파이로 보낸다(항상 전체 교체). 연결 직후와, 연결이
    // 유지되는 동안 스케줄이 추가/수정/삭제/토글될 때마다 호출한다.
    async syncSchedulesToDevice(schedules: Schedule[]): Promise<boolean> {
        return this.runOnScheduleChannel(async () => {
            if (!this.connectedDevice) return false;

            try {
                const jsonBytes = encodeScheduleSyncPayload(schedules);
                const frames = buildScheduleSyncFrames(jsonBytes);

                for (const frame of frames) {
                    if (!(await this.writeScheduleChar(frame))) {
                        return false;
                    }
                }

                console.log(`[BLE] 📤 파이로 스케줄 동기화 전송 완료: ${schedules.length}개 (${jsonBytes.length}바이트)`);
                return true;
            } catch (error) {
                console.error('[BLE] 스케줄 동기화 실패:', error);
                return false;
            }
        });
    }

    // PRESET_CHARACTERISTIC으로 프레임 하나를 전송. 실패해도 예외를 던지지
    // 않는다 -- 이 채널(또는 write 지원)이 없는 구버전 파이에 연결된 경우에도
    // 나머지 기능(제어/프리셋 위치/스케줄)은 정상 동작해야 한다.
    private async writePresetChar(bytes: number[]): Promise<boolean> {
        if (!this.connectedDevice) return false;

        try {
            const base64Data = this.uint8ArrayToBase64(new Uint8Array(bytes));
            await this.connectedDevice.writeCharacteristicWithResponseForService(
                BLIND_SERVICE_UUID,
                PRESET_CHARACTERISTIC,
                base64Data
            );
            return true;
        } catch (error) {
            console.warn('[BLE] 프리셋 채널 쓰기 실패 (구버전 파이일 수 있음):', error);
            return false;
        }
    }

    // presetChannelQueue에 작업을 이어붙여 직렬 실행시키는 헬퍼(스케줄 채널과 동일한 이유).
    private runOnPresetChannel<T>(task: () => Promise<T>): Promise<T> {
        const result = this.presetChannelQueue.then(task, task);
        this.presetChannelQueue = result.then(
            () => undefined,
            () => undefined
        );
        return result;
    }

    // 프리셋 이름/아이콘만 파이로 보낸다(배열에 담긴 슬롯만 병합). 프리셋 편집
    // 화면의 저장은 이제 requestPresetSave로 위치와 함께 보내므로, 이 함수는
    // 이름/아이콘만 따로 바꿀 때(updatePreset)만 쓰인다.
    async syncPresetInfoToDevice(items: PresetInfoSyncItem[]): Promise<boolean> {
        return this.runOnPresetChannel(async () => {
            if (!this.connectedDevice) return false;

            try {
                const jsonBytes = encodePresetInfoSyncPayload(items);
                const frames = buildPresetSyncFrames(jsonBytes);

                for (const frame of frames) {
                    if (!(await this.writePresetChar(frame))) {
                        return false;
                    }
                }

                console.log(`[BLE] 📤 파이로 프리셋 이름/아이콘 동기화 전송 완료: ${items.length}개`);
                return true;
            } catch (error) {
                console.error('[BLE] 프리셋 이름/아이콘 동기화 실패:', error);
                return false;
            }
        });
    }

    // 프리셋 저장 요청을 파이로 보낸다(이동 → 정지 대기 → 위치 확인 → 위치+이름+
    // 아이콘 저장을 파이가 끝까지 처리). 같은 START/CHUNK/END 프레이밍에 배열 대신
    // {op:"save"} 객체를 담는다. true는 "파이가 요청을 받았다"까지만 뜻하고, 진행
    // 상태/결과는 프리셋 Notify의 saveResult로 온다.
    async requestPresetSave(request: PresetSaveRequest): Promise<boolean> {
        return this.runOnPresetChannel(async () => {
            if (!this.connectedDevice) return false;

            try {
                const jsonBytes = utf8Bytes(JSON.stringify({
                    op: 'save',
                    req: request.req,
                    id: request.slot,
                    upper: request.upperPosition,
                    frame: request.lowerFramePosition,
                    blind: request.lowerBlindPosition,
                    name: request.name,
                    icon: request.icon,
                }));
                for (const frame of buildPresetSyncFrames(jsonBytes)) {
                    if (!(await this.writePresetChar(frame))) {
                        return false;
                    }
                }
                console.log(`[BLE] 📤 프리셋 ${request.slot} 저장 요청 전송 (req=${request.req})`);
                return true;
            } catch (error) {
                console.error('[BLE] 프리셋 저장 요청 실패:', error);
                return false;
            }
        });
    }

    // 파이에 "현재 프리셋 전체 목록을 Notify로 보내달라"고 요청한다 (연결 직후,
    // startPresetMonitoring()으로 구독을 마친 다음 호출). 응답은 Notify로 청크
    // 분할되어 오고, startPresetMonitoring()의 콜백에서 조립/반영된다.
    //
    // ⚠️ 예전엔 단순 Read 한 번으로 가져왔지만(고정 12바이트라 가능했음), 이제는
    // 이름/아이콘까지 포함한 JSON이라 스케줄과 동일하게 요청→청크 Notify 방식으로
    // 바꿨다(MTU를 넘는 값은 Notify가 그냥 잘려서 나가버리므로 청크가 유일하게
    // 신뢰할 수 있는 방법).
    async readDevicePresets(): Promise<DevicePresets | null> {
        if (!this.connectedDevice) return null;

        try {
            const ok = await this.runOnPresetChannel(() => this.writePresetChar([MSG_PRESET_REQUEST]));
            if (ok) {
                console.log('[BLE] 📤 파이에 프리셋 목록 요청 전송');
            }
            return null;
        } catch (error) {
            console.error('[BLE] 프리셋 읽기 실패:', error);
            return null;
        }
    }

    // 연결 유지 중 리모컨/앱 어느 쪽에서든 프리셋이 바뀌면(위치 저장, 이름/아이콘
    // 동기화, 연결 직후 readDevicePresets()의 요청에 대한 응답) 파이가 청크로
    // 나눠 보내는 Notify(START~END)를 구독하고 조립한다. 스케줄 쪽
    // startScheduleMonitoring()과 동일한 패턴.
    private startPresetMonitoring() {
        if (!this.connectedDevice) return;

        console.log('[BLE] 프리셋 Notify 구독 시작');

        try {
            this.presetNotifyBuffer = [];
            this.presetNotifyExpectedLen = null;
            // seq는 파이가 재시작하면 0부터 다시 센다. 연결마다 새로 시작하지 않으면
            // 파이 재시작 뒤에는 이전 연결의 마지막 seq를 넘을 때까지 목록을 전부 무시한다.
            this.lastAppliedPresetSeq = -1;

            this.presetMonitorSubscription = this.connectedDevice.monitorCharacteristicForService(
                BLIND_SERVICE_UUID,
                PRESET_CHARACTERISTIC,
                (error: any, characteristic: any) => {
                    if (error) {
                        console.warn('[BLE] 프리셋 Notify 구독 에러:', error);
                        return;
                    }
                    if (!characteristic?.value) return;

                    try {
                        const frame = base64ToBytes(characteristic.value);
                        const msgType = frame[0];
                        const payload = frame.slice(1);

                        // ⚠️ MSG_PRESET_START/CHUNK/END(0x50~0x52)가 아니라
                        // MSG_PRESET_NOTIFY_*(0x60~0x62)만 처리한다 -- Write 방향
                        // 프레임이 echo되어 들어와도 타입이 달라 자동으로 무시된다.
                        if (msgType === MSG_PRESET_NOTIFY_START) {
                            this.presetNotifyBuffer = [];
                            this.presetNotifyExpectedLen = (payload[0] ?? 0) | ((payload[1] ?? 0) << 8);
                            this.presetNotifySeq = (payload[2] ?? 0) | ((payload[3] ?? 0) << 8);
                            return;
                        }
                        if (msgType === MSG_PRESET_NOTIFY_CHUNK) {
                            this.presetNotifyBuffer.push(...payload);
                            return;
                        }
                        if (msgType === MSG_PRESET_NOTIFY_END) {
                            const buffer = this.presetNotifyBuffer;
                            const expectedLen = this.presetNotifyExpectedLen;
                            const seq = this.presetNotifySeq;
                            this.presetNotifyBuffer = [];
                            this.presetNotifyExpectedLen = null;
                            this.presetNotifySeq = null;

                            if (expectedLen !== null && buffer.length !== expectedLen) {
                                console.warn(`[BLE] 프리셋 Notify 길이 불일치 (기대 ${expectedLen}B, 수신 ${buffer.length}B) -- 폐기`);
                                return;
                            }

                            // 연결 직후 요청한 응답과 그 직후 편집으로 인한 응답처럼
                            // 두 전송이 거의 동시에 나가면 도착 순서가 뒤바뀔 수 있다.
                            if (seq !== null) {
                                if (seq <= this.lastAppliedPresetSeq) {
                                    console.warn(`[BLE] 프리셋 Notify 오래된 전송(seq=${seq} <= ${this.lastAppliedPresetSeq}) -- 무시`);
                                    return;
                                }
                                this.lastAppliedPresetSeq = seq;
                            }

                            const parsed = parsePresetPayload(buffer);
                            console.log('[BLE] 📥 파이 프리셋 갱신 수신:', parsed);
                            this.notifyPresetData(parsed.presets, parsed.saveResults);
                        }
                    } catch (parseError) {
                        console.warn('[BLE] 프리셋 Notify 처리 실패:', parseError);
                        this.presetNotifyBuffer = [];
                        this.presetNotifyExpectedLen = null;
                    }
                }
            );
        } catch (error) {
            console.warn('[BLE] 프리셋 Notify 구독 시작 실패:', error);
        }
    }

    // 파이의 실시간 실제 위치를 한 번 읽어온다 (연결 직후 호출).
    // 실패해도 이후 Notify(startLivePositionMonitoring)로 갱신될 수 있으니
    // 에러를 던지지 않는다 — 구버전 파이(이 characteristic이 없는)에 연결된
    // 경우에도 조용히 무시되고, 위치 표시는 기존처럼 로컬 낙관값을 유지한다.
    async readDeviceLivePosition(): Promise<DeviceLivePosition | null> {
        if (!this.connectedDevice) return null;

        try {
            const characteristic = await this.connectedDevice.readCharacteristicForService(
                BLIND_SERVICE_UUID,
                LIVE_POSITION_CHARACTERISTIC
            );

            if (!characteristic?.value) return null;

            const parsed = parseLivePositionPayload(base64ToBytes(characteristic.value));
            console.log('[BLE] 📥 파이 실시간 위치 읽기 완료:', parsed);
            this.notifyLivePositionData(parsed);
            return parsed;
        } catch (error) {
            console.warn('[BLE] 실시간 위치 읽기 실패 (구버전 파이일 수 있음):', error);
            return null;
        }
    }

    // 연결 유지 중 파이가 실제 위치가 바뀔 때마다 보내는 Notify를 구독한다.
    private startLivePositionMonitoring() {
        if (!this.connectedDevice) return;

        console.log('[BLE] 실시간 위치 Notify 구독 시작');

        try {
            this.livePositionMonitorSubscription = this.connectedDevice.monitorCharacteristicForService(
                BLIND_SERVICE_UUID,
                LIVE_POSITION_CHARACTERISTIC,
                (error: any, characteristic: any) => {
                    if (error) {
                        console.warn('[BLE] 실시간 위치 Notify 구독 에러:', error);
                        return;
                    }
                    if (characteristic?.value) {
                        const parsed = parseLivePositionPayload(base64ToBytes(characteristic.value));
                        this.notifyLivePositionData(parsed);
                    }
                }
            );
        } catch (error) {
            console.warn('[BLE] 실시간 위치 Notify 구독 시작 실패:', error);
        }
    }

    // 파이에 "현재 스케줄 전체 목록을 Notify로 보내달라"고 요청한다 (연결 직후,
    // startScheduleMonitoring()으로 구독을 마친 다음 호출). 응답은 Notify로
    // 청크 분할되어 오고, startScheduleMonitoring()의 콜백에서 조립/반영된다.
    //
    // ⚠️ 예전엔 단순 Read 한 번으로 가져왔지만, 값이 BLE ATT MTU를 넘으면
    // (MTU를 협상해도 react-native-ble-plx 기준 실제 전송에 반영 안 되는
    // 경우가 있어) 중간에 잘려서 JSON.parse가 깨지는 문제가 있었다. 이미
    // 검증된 청크 분할(START/CHUNK/END) 방식을 파이 → 앱 방향에도 그대로
    // 적용해 MTU 크기와 무관하게 항상 안전하게 받는다.
    async readDeviceSchedules(): Promise<void> {
        if (!this.connectedDevice) return;

        // writeScheduleChar를 scheduleChannelQueue를 통해 호출한다 -- 이 요청과
        // syncTimeToDevice()의 시간 동기화 전송이 우연히 겹쳐서 파이 쪽 조립
        // 버퍼가 섞이는 걸 막기 위해서다(같은 채널을 쓰는 모든 전송이 이 큐로
        // 직렬화된다).
        await this.runOnScheduleChannel(async () => {
            const ok = await this.writeScheduleChar([MSG_SCHED_REQUEST]);
            if (ok) {
                console.log('[BLE] 📤 파이에 스케줄 목록 요청 전송');
            }
        });
    }

    // 연결 유지 중 파이가 스케줄이 바뀔 때마다(앱 편집 반영, 스케줄 실행에
    // 따른 lastRunAt/enabled 변경, 연결 직후 readDeviceSchedules()의 요청에 대한
    // 응답) 청크로 나눠 보내는 Notify(START~END)를 구독하고 조립한다.
    private startScheduleMonitoring() {
        if (!this.connectedDevice) return;

        console.log('[BLE] 스케줄 Notify 구독 시작');

        try {
            this.scheduleNotifyBuffer = [];
            this.scheduleNotifyExpectedLen = null;
            // 프리셋과 같은 이유(파이 재시작 시 seq가 0부터 다시 시작)로 연결마다 초기화한다.
            this.lastAppliedScheduleSeq = -1;

            this.scheduleMonitorSubscription = this.connectedDevice.monitorCharacteristicForService(
                BLIND_SERVICE_UUID,
                SCHEDULE_CHARACTERISTIC,
                (error: any, characteristic: any) => {
                    if (error) {
                        console.warn('[BLE] 스케줄 Notify 구독 에러:', error);
                        return;
                    }
                    if (!characteristic?.value) return;

                    try {
                        const frame = base64ToBytes(characteristic.value);
                        const msgType = frame[0];
                        const payload = frame.slice(1);

                        // ⚠️ MSG_SCHED_START/CHUNK/END(0x10~0x12)가 아니라
                        // MSG_SCHED_NOTIFY_*(0x30~0x32)만 처리한다. Write 방향
                        // 프레임이 echo되어 이 콜백에 들어올 수 있는데, 타입이
                        // 다르므로 여기서 자동으로 무시된다(아래 세 if에 안 걸리고
                        // 그냥 지나감).
                        if (msgType === MSG_SCHED_NOTIFY_START) {
                            this.scheduleNotifyBuffer = [];
                            this.scheduleNotifyExpectedLen = (payload[0] ?? 0) | ((payload[1] ?? 0) << 8);
                            this.scheduleNotifySeq = (payload[2] ?? 0) | ((payload[3] ?? 0) << 8);
                            console.log(`[BLE] 스케줄 Notify 시작 (seq=${this.scheduleNotifySeq}, 길이=${this.scheduleNotifyExpectedLen}B)`);
                            return;
                        }
                        if (msgType === MSG_SCHED_NOTIFY_CHUNK) {
                            this.scheduleNotifyBuffer.push(...payload);
                            return;
                        }
                        if (msgType === MSG_SCHED_NOTIFY_END) {
                            const buffer = this.scheduleNotifyBuffer;
                            const expectedLen = this.scheduleNotifyExpectedLen;
                            const seq = this.scheduleNotifySeq;
                            this.scheduleNotifyBuffer = [];
                            this.scheduleNotifyExpectedLen = null;
                            this.scheduleNotifySeq = null;

                            if (expectedLen !== null && buffer.length !== expectedLen) {
                                console.warn(`[BLE] 스케줄 Notify 길이 불일치 (기대 ${expectedLen}B, 수신 ${buffer.length}B) -- 폐기`);
                                return;
                            }

                            // 연결 직후 요청한 응답과, 그 직후 편집으로 발생한 응답처럼
                            // 두 전송이 거의 동시에 나가면 도착 순서가 뒤바뀔 수 있다.
                            // seq가 이미 반영한 것보다 오래됐으면(같거나 작으면) 무시해서
                            // 최신 값이 옛날 값에 덮어써지는 걸 막는다.
                            if (seq !== null) {
                                if (seq <= this.lastAppliedScheduleSeq) {
                                    console.warn(`[BLE] 스케줄 Notify 오래된 전송(seq=${seq} <= ${this.lastAppliedScheduleSeq}) -- 무시`);
                                    return;
                                }
                                this.lastAppliedScheduleSeq = seq;
                            }

                            const parsed = parseSchedulesPayload(buffer);
                            console.log(`[BLE] 📥 파이 스케줄 수신 완료: ${parsed.length}개`);
                            this.notifyScheduleData(parsed);
                        }
                    } catch (parseError) {
                        // JSON.parse 실패 등이 여기서 터지면 네이티브 콜백 안이라
                        // 못 잡으면 앱 전체가 죽을 수 있다 -- 반드시 삼킨다.
                        console.warn('[BLE] 스케줄 Notify 처리 실패:', parseError);
                        this.scheduleNotifyBuffer = [];
                        this.scheduleNotifyExpectedLen = null;
                    }
                }
            );
        } catch (error) {
            console.warn('[BLE] 스케줄 Notify 구독 시작 실패:', error);
        }
    }

    // INSTALL_CONFIG_CHARACTERISTIC으로 프레임 하나를 전송. 구버전 파이(채널 없음)에서도
    // 나머지 기능이 동작해야 하므로 예외를 던지지 않는다.
    private async writeInstallConfigChar(bytes: number[]): Promise<boolean> {
        if (!this.connectedDevice) return false;

        try {
            const base64Data = this.uint8ArrayToBase64(new Uint8Array(bytes));
            await this.connectedDevice.writeCharacteristicWithResponseForService(
                BLIND_SERVICE_UUID,
                INSTALL_CONFIG_CHARACTERISTIC,
                base64Data
            );
            return true;
        } catch (error) {
            console.warn('[BLE] 설치값 채널 쓰기 실패 (구버전 파이일 수 있음):', error);
            return false;
        }
    }

    // 파이에 현재 설치값을 Notify로 보내달라고 요청한다 (연결 직후, 구독 다음에 호출).
    async requestInstallConfig(): Promise<void> {
        const ok = await this.writeInstallConfigChar([MSG_CONFIG_REQUEST]);
        if (ok) {
            console.log('[BLE] 📤 파이에 설치값 요청 전송');
        }
    }

    // 창문 높이(mm)를 파이로 보낸다. 적용 결과는 Notify(MSG_CONFIG_NOTIFY_STATUS)로 온다.
    async setWindowHeight(heightMm: number): Promise<boolean> {
        if (!Number.isInteger(heightMm) || heightMm < 1 || heightMm > WINDOW_HEIGHT_MAX_MM) {
            console.warn(`[BLE] 창문 높이 범위 오류: ${heightMm}`);
            return false;
        }
        const ok = await this.writeInstallConfigChar([
            MSG_CONFIG_SET_HEIGHT,
            heightMm & 0xff,
            (heightMm >>> 8) & 0xff,
        ]);
        if (ok) {
            console.log(`[BLE] 📤 창문 높이 변경 전송: ${heightMm}mm`);
        }
        return ok;
    }

    // 파이가 설치값 상태를 보낼 때마다(요청 응답, 변경 결과) Notify를 받는다.
    private startInstallConfigMonitoring() {
        if (!this.connectedDevice) return;

        try {
            this.installConfigMonitorSubscription = this.connectedDevice.monitorCharacteristicForService(
                BLIND_SERVICE_UUID,
                INSTALL_CONFIG_CHARACTERISTIC,
                (error: any, characteristic: any) => {
                    if (error) {
                        console.warn('[BLE] 설치값 Notify 구독 에러 (구버전 파이일 수 있음):', error);
                        return;
                    }
                    if (!characteristic?.value) return;

                    const frame = base64ToBytes(characteristic.value);
                    if (frame[0] === MSG_CALIB_NOTIFY) {
                        const event = parseCalibrationPayload(frame.slice(1));
                        if (event) {
                            console.log('[BLE] 📥 보정 상태 수신:', event);
                            this.calibrationListeners.forEach(listener => listener(event));
                        }
                        return;
                    }
                    // Write 방향(0x70/0x73~0x77) 프레임이 echo돼도 타입이 달라 여기서 무시된다.
                    if (frame[0] !== MSG_CONFIG_NOTIFY_STATUS) return;

                    const parsed = parseInstallConfigPayload(frame.slice(1));
                    if (!parsed) {
                        console.warn('[BLE] 설치값 Notify 길이 오류:', frame.length);
                        return;
                    }
                    console.log('[BLE] 📥 설치값 수신:', parsed);
                    this.installConfigListeners.forEach(listener => listener(parsed));
                }
            );
        } catch (error) {
            console.warn('[BLE] 설치값 Notify 구독 시작 실패:', error);
        }
    }

    addInstallConfigListener(listener: InstallConfigListener) {
        this.installConfigListeners.push(listener);
    }

    removeInstallConfigListener(listener: InstallConfigListener) {
        this.installConfigListeners = this.installConfigListeners.filter(l => l !== listener);
    }

    // ── 위치 오차 보정 (원점 재설정) ──
    async enterCalibration(): Promise<boolean> {
        return this.writeInstallConfigChar([MSG_CALIB_ENTER]);
    }

    async cancelCalibration(): Promise<boolean> {
        if (this.calibrationJogInFlight) await this.calibrationJogInFlight;
        return this.writeInstallConfigChar([MSG_CALIB_CANCEL]);
    }

    // 누르는 동안 약 0.2초마다 호출된다. 이전 이동 쓰기가 진행 중이면 건너뛰고,
    // 정지(0)는 진행 중인 쓰기가 끝난 뒤 반드시 보낸다.
    async calibrationJog(axis: CalibrationAxis, direction: CalibrationDirection): Promise<boolean> {
        if (direction !== 0 && this.calibrationJogInFlight) return true;
        if (direction === 0 && this.calibrationJogInFlight) await this.calibrationJogInFlight;
        const write = this.writeInstallConfigChar([MSG_CALIB_JOG, axis, direction]);
        this.calibrationJogInFlight = write;
        try {
            return await write;
        } finally {
            if (this.calibrationJogInFlight === write) this.calibrationJogInFlight = null;
        }
    }

    async setCalibrationOrigin(): Promise<boolean> {
        if (this.calibrationJogInFlight) await this.calibrationJogInFlight;
        return this.writeInstallConfigChar([MSG_CALIB_SET_ORIGIN]);
    }

    addCalibrationListener(listener: CalibrationListener) {
        this.calibrationListeners.push(listener);
    }

    removeCalibrationListener(listener: CalibrationListener) {
        this.calibrationListeners = this.calibrationListeners.filter(l => l !== listener);
    }

    // 옵저버 패턴 등록
    addConnectionListener(listener: ConnectionListener) {
        this.connectionListeners.push(listener);
    }

    removeConnectionListener(listener: ConnectionListener) {
        this.connectionListeners = this.connectionListeners.filter(l => l !== listener);
    }

    addPresetDataListener(listener: PresetDataListener) {
        this.presetDataListeners.push(listener);
    }

    removePresetDataListener(listener: PresetDataListener) {
        this.presetDataListeners = this.presetDataListeners.filter(l => l !== listener);
    }

    addLivePositionListener(listener: LivePositionListener) {
        this.livePositionListeners.push(listener);
    }

    removeLivePositionListener(listener: LivePositionListener) {
        this.livePositionListeners = this.livePositionListeners.filter(l => l !== listener);
    }

    addScheduleDataListener(listener: ScheduleDataListener) {
        this.scheduleDataListeners.push(listener);
    }

    removeScheduleDataListener(listener: ScheduleDataListener) {
        this.scheduleDataListeners = this.scheduleDataListeners.filter(l => l !== listener);
    }

    private notifyConnectionState(isConnected: boolean, quiet: boolean = false) {
        this.connectionListeners.forEach(listener => listener(isConnected, quiet));
    }

    private notifyPresetData(data: DevicePresets, saveResults: DevicePresetSaveResults) {
        this.presetDataListeners.forEach(listener => listener(data, saveResults));
    }

    private notifyLivePositionData(data: DeviceLivePosition) {
        this.livePositionListeners.forEach(listener => listener(data));
    }

    private notifyScheduleData(data: Schedule[]) {
        this.scheduleDataListeners.forEach(listener => listener(data));
    }
}

// 싱글톤 인스턴스 - 웹 또는 Expo Go에서는 Mock, 네이티브 빌드에서는 실제 BLE Manager 사용
function createBleManager() {
    if (Platform.OS === 'web') {
        return new MockBluetoothDataManager();
    }
    try {
        return new BluetoothDataManager();
    } catch (e) {
        console.warn('[BLE] 네이티브 BLE 모듈을 로드할 수 없습니다 (Expo Go 환경). Mock 모드로 전환합니다.', e);
        return new MockBluetoothDataManager();
    }
}

export const bleManager = createBleManager();
