import React, { createContext, useContext, useReducer, useEffect, useCallback, useRef, useState, ReactNode } from 'react';
import { Alert } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppSettings, BlindState, Preset, Schedule } from '../types';
import {
    bleManager, DevicePresets, DevicePresetSaveResult, DevicePresetSaveResults, DeviceLivePosition, DeviceInstallConfig,
    CalibrationAxis, CalibrationDirection, CalibrationEvent, CalibrationResult,
} from '../services/bleManager';
import { ensureNotificationPermission, sendLocalNotification } from '../services/notifications';
import { createScheduleId } from '../services/scheduleEngine';

// ==========================================
// Command ID 상수 (BLE 2-Byte 프로토콜 규격)
// ==========================================
const CMD = {
    STOP: 0x00,  // 긴급 정지
    UPPER: 0x01,  // 상단 롤러 블라인드
    LOWER_F: 0x02,  // 하단 프레임
    LOWER_B: 0x03,  // 하단 롤러 블라인드
    PRESET_EXEC: 0xA1,  // 프리셋 슬롯(1~3) 실행
};

// 프리셋 저장 요청 후 파이가 "받았음(pending)"을 알려줄 때까지 기다리는 시간.
// 이 안에 아무 응답이 없으면 요청이 전달되지 않았거나 구버전 파이로 본다.
const PRESET_SAVE_ACK_TIMEOUT_MS = 5000;
// 저장 결과를 기다리는 최대 시간. 파이 쪽 제한(main.py PRESET_SAVE_TIMEOUT_SEC=120초)보다 길게 잡는다.
const PRESET_SAVE_RESULT_TIMEOUT_MS = 150000;

// 정지 명령 재전송. 블루투스 쓰기 응답을 받지 못하면(전송 실패) 잠깐 뒤 다시 보내고,
// 이 횟수를 모두 실패하면 앱으로는 멈추지 못한 것으로 보고 사용자에게 알린다.
const STOP_SEND_ATTEMPTS = 3;
const STOP_RETRY_DELAY_MS = 300;

// 프리셋 저장 결과(PresetScreen이 사용자 안내에 사용)
// - ok: 파이가 위치+이름+아이콘 저장 완료 / failed: 파이가 거부·중단(reason)
// - disconnected: 진행 중 연결 끊김 -- 파이는 계속 진행하고, 다시 연결되면 결과를 알려준다
// - timeout: 연결은 유지됐는데 결과가 안 옴(결과가 늦게 오면 그때 알려준다)
// - no_ack: 파이가 요청을 받았다는 응답이 없음 / send_failed: 전송 실패 / not_connected: 연결 안 됨
export type PresetSaveOutcome =
    | { status: 'ok' }
    | { status: 'failed'; reason: string }
    | { status: 'disconnected' | 'timeout' | 'no_ack' | 'send_failed' | 'not_connected' };

// 파이가 보내는 실패 사유 → 사용자 안내 문구
export function describePresetSaveFailure(reason: string): string {
    switch (reason) {
        case 'interrupted': return '저장하는 동안 정지나 다른 이동 명령(앱/리모컨/스케줄)이 들어와 저장을 취소했어요.';
        case 'timeout': return '정해진 시간 안에 목표 위치에 도착하지 못해 저장하지 않았어요.';
        case 'position_changed': return '멈춘 위치가 목표와 달라 저장하지 않았어요.';
        case 'calibrating': return '위치 오차 보정 중이라 저장할 수 없어요.';
        case 'link_unavailable': return '하단 본체와 통신이 되지 않아 저장할 수 없어요.';
        case 'reference_missing': return '기준 위치가 등록되지 않아 저장할 수 없어요.';
        case 'config_unavailable': return '설치값 설정이 끝나지 않아 저장할 수 없어요.';
        case 'unsafe_target': return '안전거리 때문에 이 위치로 움직일 수 없어요.';
        case 'start_failed': return '모터를 움직이지 못해 저장하지 않았어요.';
        case 'restarted': return '저장하는 동안 기기가 다시 시작돼 저장되지 않았어요.';
        case 'save_failed': return '기기 저장소에 기록하지 못했어요.';
        case 'local_only': return '하단 본체 없이 실행 중이라 저장할 수 없어요.';
        case 'invalid_request': return '저장 요청 값이 올바르지 않아요.';
        case 'error': return '기기에서 오류가 발생해 저장하지 못했어요. 잠시 후 다시 시도해주세요.';
        default: return `기기가 저장하지 못했어요. (${reason || '알 수 없는 사유'})`;
    }
}

// 파이가 실시간으로 보내주는 실제 위치(Notify)와 "방금 내가 직접 조작한" 로컬
// 낙관적 값이 충돌하는 것을 막기 위한 유예 시간(ms). 슬라이더를 드래그하는
// 동안에는 onValueChange가 계속 호출되며 축별 최종 조작 시각이 매번 갱신되므로,
// 드래그 중에는 파이 값이 절대 화면을 덮어쓰지 않는다. 손을 뗀 뒤 이 시간이
// 지나야 비로소 파이가 보고하는 실측값으로 동기화된다 — 그래야 아직 모터가
// 목표에 도달하기 전(약 20초 소요)의 중간값이 슬라이더를 뒤로 튕기지 않는다.
const LIVE_SYNC_GRACE_MS = 2000;

const STORAGE_KEYS = {
    BLIND_POSITIONS: '@iotsbc/blind_positions',
    PRESETS: '@iotsbc/presets',
    SCHEDULES: '@iotsbc/schedules',
    SETTINGS: '@iotsbc/settings',
    // 결과를 아직 확인하지 못한 프리셋 저장 요청({req, slot, name}). 저장 도중 연결이
    // 끊기거나 앱이 꺼져도, 다시 연결됐을 때 파이의 saveResult와 맞춰 결과를 알려준다.
    PENDING_PRESET_SAVE: '@iotsbc/pending_preset_save',
};

interface PendingPresetSave {
    req: number;
    slot: number;
    name: string;
}

interface SavedPositions {
    upperPosition: number;
    lowerFramePosition: number;
    lowerBlindPosition: number;
}

const initialBlindState: BlindState = {
    upperBlind: { position: 50, targetPosition: 50 },
    lowerBlind: {
        frame: { position: 50, targetPosition: 50 },
        blind: { position: 50, targetPosition: 50 },
    },
    connection: { status: 'disconnected' },
    sensors: {
        upperPosition: 50,
        lowerFramePosition: 50,
        lowerBlindPosition: 50,
    },
};

/* Preset.upperPosition은 raw(하단 프레임과 무관한 절대값)로 저장된다. 다른 화면은
   전부 "하단 프레임 기준 상대%"로 해석하므로, 프리셋을 "상단 블라인드 N%"로
   의도했다면 raw = N × (lowerFramePosition/100)으로 미리 환산해서 넣어야 한다.
   ('낮' 프리셋: 상대 50% 의도 × 하단 프레임 50% = raw 25) */
const defaultPresets: Preset[] = [
    { id: 1, name: '아침', upperPosition: 0, lowerFramePosition: 0, lowerBlindPosition: 0, icon: 'weather-sunny' },
    { id: 2, name: '낮', upperPosition: 25, lowerFramePosition: 50, lowerBlindPosition: 50, icon: 'white-balance-sunny' },
    { id: 3, name: '밤', upperPosition: 100, lowerFramePosition: 100, lowerBlindPosition: 100, icon: 'weather-night' },
];

const defaultSchedules: Schedule[] = [
    { id: 'seed-morning', name: '아침 기상', enabled: true, time: '07:00', days: [1, 2, 3, 4, 5], presetId: 1 },
    { id: 'seed-evening', name: '저녁 퇴근', enabled: true, time: '18:30', days: [1, 2, 3, 4, 5], presetId: 2 },
    { id: 'seed-night', name: '취침', enabled: false, time: '23:00', days: [0, 1, 2, 3, 4, 5, 6], presetId: 3 },
];

const defaultSettings: AppSettings = {
    notifications: true,
    autoConnect: true,
    darkMode: false,
};

// ==========================================
// Reducer & Types
// ==========================================
interface BlindContextState {
    blindState: BlindState;
    presets: Preset[];
    schedules: Schedule[];
    settings: AppSettings;
}

type BlindAction =
    | { type: 'SET_UPPER_POSITION'; payload: number }
    | { type: 'SET_LOWER_FRAME_POSITION'; payload: number }
    | { type: 'SET_LOWER_BLIND_POSITION'; payload: number }
    | { type: 'SET_CONNECTION_STATUS'; payload: BlindState['connection'] }
    | { type: 'SET_SENSOR_DATA'; payload: Partial<BlindState['sensors']> }
    | { type: 'APPLY_PRESET'; payload: Preset }
    | { type: 'UPDATE_PRESET'; payload: Preset }
    | { type: 'SET_PRESETS'; payload: Preset[] }
    | { type: 'SET_SCHEDULES'; payload: Schedule[] }
    | { type: 'SET_SETTINGS'; payload: AppSettings }
    | { type: 'APPLY_POSITIONS'; payload: SavedPositions }
    | { type: 'LOAD_SAVED_STATE'; payload: { positions: SavedPositions; presets?: Preset[] } };

function blindReducer(state: BlindContextState, action: BlindAction): BlindContextState {
    switch (action.type) {
        case 'SET_UPPER_POSITION':
            return { ...state, blindState: { ...state.blindState, upperBlind: { ...state.blindState.upperBlind, position: action.payload } } };
        case 'SET_LOWER_FRAME_POSITION':
            return { ...state, blindState: { ...state.blindState, lowerBlind: { ...state.blindState.lowerBlind, frame: { ...state.blindState.lowerBlind.frame, position: action.payload } } } };
        case 'SET_LOWER_BLIND_POSITION':
            return { ...state, blindState: { ...state.blindState, lowerBlind: { ...state.blindState.lowerBlind, blind: { ...state.blindState.lowerBlind.blind, position: action.payload } } } };
        case 'SET_CONNECTION_STATUS':
            return { ...state, blindState: { ...state.blindState, connection: action.payload } };
        case 'SET_SENSOR_DATA':
            // ⚠️ 부분 업데이트를 리듀서가 직접 병합한다(항상 최신 state 기준). 예전엔
            // 호출부에서 {...state.blindState.sensors, ...data}로 미리 합쳐서
            // dispatch했는데, 그 state가 컴포넌트 마운트 시점에 고정된 stale
            // 클로저였다(관련 useEffect의 deps가 []) -- 그래서 목업 센서
            // interval(handleSensorData)이 5초마다 돌 때마다, 그사이 다른 경로로
            // (예: 실시간 위치 Notify) 갱신된 필드가 마운트 시점 기본값으로
            // 되돌아가버리는 문제가 있었다.
            return { ...state, blindState: { ...state.blindState, sensors: { ...state.blindState.sensors, ...action.payload } } };
        case 'APPLY_PRESET':
            return {
                ...state,
                blindState: {
                    ...state.blindState,
                    upperBlind: { ...state.blindState.upperBlind, position: action.payload.upperPosition },
                    lowerBlind: {
                        frame: { ...state.blindState.lowerBlind.frame, position: action.payload.lowerFramePosition },
                        blind: { ...state.blindState.lowerBlind.blind, position: action.payload.lowerBlindPosition },
                    },
                },
            };
        case 'UPDATE_PRESET':
            return { ...state, presets: state.presets.map((p) => p.id === action.payload.id ? action.payload : p) };
        case 'SET_PRESETS':
            return { ...state, presets: action.payload };
        case 'SET_SCHEDULES':
            return { ...state, schedules: action.payload };
        case 'SET_SETTINGS':
            return { ...state, settings: action.payload };
        case 'APPLY_POSITIONS':
            return {
                ...state,
                blindState: {
                    ...state.blindState,
                    upperBlind: { ...state.blindState.upperBlind, position: action.payload.upperPosition },
                    lowerBlind: {
                        frame: { ...state.blindState.lowerBlind.frame, position: action.payload.lowerFramePosition },
                        blind: { ...state.blindState.lowerBlind.blind, position: action.payload.lowerBlindPosition },
                    },
                },
            };
        case 'LOAD_SAVED_STATE':
            return {
                ...state,
                blindState: {
                    ...state.blindState,
                    upperBlind: { ...state.blindState.upperBlind, position: action.payload.positions.upperPosition },
                    lowerBlind: {
                        frame: { ...state.blindState.lowerBlind.frame, position: action.payload.positions.lowerFramePosition },
                        blind: { ...state.blindState.lowerBlind.blind, position: action.payload.positions.lowerBlindPosition },
                    },
                    // Home 화면이 보는 sensors.*도 같이 채워둔다 -- 안 그러면 연결 전까지
                    // (실시간 위치 Notify가 한 번도 안 온 상태) 기본값(50/50/50)이
                    // 잠깐 보였다가 바뀌는 게 아니라, 마지막으로 저장했던 실제 위치를
                    // 곧바로 보여줄 수 있다.
                    sensors: {
                        ...state.blindState.sensors,
                        upperPosition: action.payload.positions.upperPosition,
                        lowerFramePosition: action.payload.positions.lowerFramePosition,
                        lowerBlindPosition: action.payload.positions.lowerBlindPosition,
                    },
                },
                presets: action.payload.presets || state.presets,
            };
        default:
            return state;
    }
}

// ==========================================
// Context Provider
// ==========================================
interface BlindContextType extends BlindContextState {
    setUpperPosition: (position: number) => void;
    setLowerFramePosition: (position: number) => void;
    setLowerBlindPosition: (position: number) => void;
    /** 실행 명령을 보냈으면 true, 연결 안 됨/미저장 등으로 막혔으면 false */
    applyPreset: (preset: Preset) => boolean;
    updatePreset: (preset: Preset) => void;
    /** 프리셋(위치+이름+아이콘)을 파이에 저장한다. 파이가 목표로 이동 → 정지 확인 →
     *  저장까지 끝까지 처리하고, 앱은 결과만 기다린다. */
    savePresetToDevice: (preset: Preset) => Promise<PresetSaveOutcome>;
    /** 프리셋 저장(요청 ~ 파이의 결과 수신) 진행 중 여부. 이 동안은
     *  하단 탭 이동도 막아야 해서(AppNavigator) 화면 로컬 state가 아니라
     *  전역으로 노출한다. */
    isSavingPreset: boolean;
    setSavingPreset: (saving: boolean) => void;
    /** 전체 정지. 파이가 정지 명령을 받았으면 true, 재전송까지 모두 실패하면 false(경고창 표시). */
    stopAll: () => Promise<boolean>;
    scanAndConnect: () => void;
    /** 사용자가 직접 블라인드 기기와의 BLE 연결을 끊는다. 파이는 한 번에 한 대만
     *  연결을 받으므로, 다 쓴 뒤 끊어줘야 다른 사람이 연결할 수 있다. */
    disconnectDevice: () => void;
    /* ── 스케줄 ── */
    addSchedule: (schedule: Omit<Schedule, 'id'>) => Schedule;
    updateSchedule: (schedule: Schedule) => void;
    deleteSchedule: (id: string) => void;
    toggleSchedule: (id: string) => void;
    /* ── 설정 ── */
    /** 설정 일부를 바꾸고 즉시 저장한다 (예: updateSettings({ autoConnect: false })) */
    updateSettings: (patch: Partial<AppSettings>) => void;
    /** 현재 연결된 실제 기기의 이름/ID (연결 안 됐으면 null) */
    getConnectedDeviceInfo: () => { name: string | null; id: string | null } | null;
    /* ── 설치값 ── */
    /** 파이가 알려준 설치값. null = 연결 안 됨 또는 아직 모름(구버전 파이 포함).
     *  installConfig.heightMm === null 이면 파이에 창문 높이가 없는 상태(새 설치). */
    installConfig: DeviceInstallConfig | null;
    /** 창문 높이(mm)를 파이로 보내고 적용 결과를 기다린다. */
    setWindowHeight: (heightMm: number) => Promise<WindowHeightResult>;
    /* ── 위치 오차 보정 ── */
    /** 파이를 보정 모드로 전환한다(일반 명령 차단, 축별 수동 이동 허용). */
    enterCalibration: () => Promise<CalibrationOutcome>;
    /** 보정 모드를 취소한다(원점 변경 없음). */
    cancelCalibration: () => void;
    /** 누르는 동안 약 0.2초마다 호출. direction 0 = 정지. */
    calibrationJog: (axis: CalibrationAxis, direction: CalibrationDirection) => void;
    /** 세 축의 현재 위치를 0,0,0으로 등록한다. */
    setCalibrationOrigin: () => Promise<CalibrationOutcome>;
}

const BlindContext = createContext<BlindContextType | undefined>(undefined);

// 창문 높이 변경 결과
// - ok: 파이가 새 높이로 적용 완료 / rejected: 파이가 값 검증에서 거부
// - error: 파이가 저장/적용 중 실패 / timeout: 응답 없음 / disconnected: 전송 전후 연결 끊김
export type WindowHeightResult = 'ok' | 'rejected' | 'error' | 'timeout' | 'disconnected';

// 높이 변경 후 파이의 결과 Notify를 기다리는 최대 시간. 파이는 모터 정지 →
// 상태 재계산 → 파일 저장(fsync)까지 마친 뒤 결과를 보내므로 넉넉히 잡는다.
const INSTALL_CONFIG_RESPONSE_TIMEOUT_MS = 5000;

// 위치 오차 보정 요청 결과. CalibrationResult(파이 응답) + 앱 쪽 실패 사유.
export type CalibrationOutcome = CalibrationResult | 'timeout' | 'disconnected' | 'error';
// 보정 모드 진입 응답 대기 시간 (파이는 진행 중인 이동을 멈추고 바로 응답한다)
const CALIBRATION_ENTER_TIMEOUT_MS = 3000;
// 원점 등록 응답 대기 시간. 파이는 관성 대기(0.2초) 후 Nano 재동기화를 최대 4초
// 기다린 뒤 응답하므로 그보다 넉넉히 잡는다.
const CALIBRATION_ORIGIN_TIMEOUT_MS = 8000;

export function BlindProvider({ children }: { children: ReactNode }) {
    const [state, dispatch] = useReducer(blindReducer, {
        blindState: initialBlindState,
        presets: defaultPresets,
        schedules: defaultSchedules,
        settings: defaultSettings,
    });

    const [isSavingPreset, setSavingPreset] = useState(false);
    const [installConfig, setInstallConfig] = useState<DeviceInstallConfig | null>(null);
    // setWindowHeight()가 기다리는 중인 결과 콜백. 새 설치값 Notify가 오면 호출된다.
    // 받은 값이 결과로 인정되면 true를 돌려준다(아니면 계속 기다림).
    const installWaiterRef = useRef<((config: DeviceInstallConfig | null) => boolean) | null>(null);
    // 보정 요청들이 기다리는 응답 콜백 목록. null = 연결 끊김. 처리했으면 true.
    const calibrationWaitersRef = useRef<Array<(event: CalibrationEvent | null) => boolean>>([]);
    // 결과를 아직 확인하지 못한 프리셋 저장 요청(AsyncStorage에도 같이 보관).
    const pendingPresetSaveRef = useRef<PendingPresetSave | null>(null);
    // savePresetToDevice()가 결과를 기다리는 중일 때의 콜백. null 인자 = 연결 끊김.
    // 기다리는 쪽이 없으면(끊긴 뒤 재연결, 앱 재시작) handleDevicePresets가 직접 결과를 알린다.
    const presetSaveWaiterRef = useRef<((result: DevicePresetSaveResult | null) => void) | null>(null);
    // 현재 연결된 파이에 위치가 저장돼 있는 슬롯 번호들. null = 아직 파이 목록을 못 받음(모름).
    const deviceSavedSlotsRef = useRef<Set<number> | null>(null);
    const saveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
    // 스케줄 타이머는 렌더와 무관하게 최신 값을 봐야 하므로 ref 로 추적
    const schedulesRef = useRef<Schedule[]>(state.schedules);
    // 파이로 보내는 스케줄 전체 동기화(BLE Write)를 디바운스하는 타이머 —
    // BLE 트래픽을 줄이기 위한 것일 뿐, 아래 두 세대 번호가 정확성을 보장한다.
    const scheduleSyncTimeoutRef = useRef<NodeJS.Timeout | null>(null);
    // 로컬 편집 "세대" 번호 — persistSchedules가 호출될 때마다 1씩 증가한다.
    // scheduleSyncedGenerationRef: 그 세대의 편집이 파이에 실제로 전송 완료된
    // 시점의 세대 번호. 이 둘이 다르면(= 아직 파이에 반영 확인 안 된 로컬
    // 편집이 남아있으면) handleDeviceSchedules는 파이의 Notify를 무시한다.
    //
    // ⚠️ 디바운스 시간을 아무리 늘려도 "그보다 빠르게 계속 편집"하면 다시
    // 깨지는 타이밍 의존적인 문제였다. 토글/삭제를 연속으로 여러 번 누르면
    // 매번 전체 목록 Write + 파이의 Notify 응답이라는 왕복이 그만큼 쌓이는데,
    // 각 응답은 "그 시점까지의 중간 상태"를 담고 있어서 나중 응답이 도착하기
    // 전에 먼저 온 오래된 응답이 화면을 잠깐 덮어써 꺼졌다 켜졌다 반복되는
    // 것처럼 보였다. 세대 번호로 "로컬이 더 최신"임을 명시적으로 추적하면
    // 타이밍과 무관하게 항상 정확하다 — 로컬 편집이 진행 중인 동안 온 Notify는
    // 몇 개가 오든 다 무시되고, 마지막 편집이 실제로 파이에 반영 완료된
    // 뒤에만 다시 Notify를 신뢰한다.
    const scheduleEditGenerationRef = useRef(0);
    const scheduleSyncedGenerationRef = useRef(0);
    const presetsRef = useRef<Preset[]>(state.presets);
    const settingsRef = useRef<AppSettings>(state.settings);
    const positionsRef = useRef<SavedPositions>({
        upperPosition: 50, lowerFramePosition: 50, lowerBlindPosition: 50,
    });
    // 축별로 "마지막으로 내가 직접 명령을 보낸 시각". 파이의 실시간 위치 Notify를
    // 반영할지 말지 판단하는 유예 기간(LIVE_SYNC_GRACE_MS) 계산에 쓰인다.
    const lastLocalEditRef = useRef<{ upper: number; lowerFrame: number; lowerBlind: number }>({
        upper: 0, lowerFrame: 0, lowerBlind: 0,
    });
    // 연결 상태 변경 알림은 "이전과 달라졌을 때"만 보내야 하므로 직전 값을 기억해둔다
    // (null = 아직 한 번도 안 받음 → 첫 콜백에서는 알림을 보내지 않음)
    const prevConnectedRef = useRef<boolean | null>(null);

    useEffect(() => { schedulesRef.current = state.schedules; }, [state.schedules]);
    useEffect(() => { presetsRef.current = state.presets; }, [state.presets]);
    useEffect(() => { settingsRef.current = state.settings; }, [state.settings]);

    const scanAndConnect = useCallback(() => {
        // 사용자가 직접 누른 연결이라 기기를 찾지 못하면 이유(다른 휴대폰 사용 중 등)를 안내한다.
        bleManager.connectToDevice('IoTSBC', { notifyIfNotFound: true });
    }, []);

    const disconnectDevice = useCallback(() => {
        bleManager.disconnect();
    }, []);

    // 결과 확인 전인 프리셋 저장 요청을 메모리와 AsyncStorage에 함께 기록/삭제한다.
    const storePendingPresetSave = useCallback((pending: PendingPresetSave | null) => {
        pendingPresetSaveRef.current = pending;
        const job = pending
            ? AsyncStorage.setItem(STORAGE_KEYS.PENDING_PRESET_SAVE, JSON.stringify(pending))
            : AsyncStorage.removeItem(STORAGE_KEYS.PENDING_PRESET_SAVE);
        job.catch((e) => console.error('[BlindContext] 프리셋 저장 대기 정보 기록 실패', e));
    }, []);

    // 현재 로컬 스케줄 전체를 파이로 보낸다. 성공했고 그 사이 새 편집이 없었으면
    // "동기화 완료"로 표시해, 그때부터 다시 파이가 보내는 목록을 따른다.
    const pushSchedulesToDevice = useCallback(async (): Promise<boolean> => {
        const generation = scheduleEditGenerationRef.current;
        const ok = await bleManager.syncSchedulesToDevice(schedulesRef.current);
        if (ok && generation === scheduleEditGenerationRef.current) {
            scheduleSyncedGenerationRef.current = generation;
        }
        return ok;
    }, []);

    useEffect(() => {
        // quiet: 자동 재연결 중 생긴 짧은 연결/끊김(다른 폰 사용 중 등) — 알림 생략
        const handleConnectionChange = (isConnected: boolean, quiet: boolean = false) => {
            dispatch({
                type: 'SET_CONNECTION_STATUS',
                payload: { status: isConnected ? 'connected' : 'disconnected' }
            });

            // 상태 변경 알림 — 최초 콜백(prev===null)은 앱 시작 시점 초기화일 뿐이라 제외
            if (!quiet && settingsRef.current.notifications && prevConnectedRef.current !== null && prevConnectedRef.current !== isConnected) {
                sendLocalNotification(
                    isConnected ? '기기 연결됨' : '기기 연결 끊김',
                    isConnected ? 'IoTSBC 기기와 연결되었습니다.' : 'IoTSBC 기기와 연결이 끊어졌습니다.'
                );
            }
            prevConnectedRef.current = isConnected;

            // 파이는 RTC가 없어 전원이 켜진 뒤 BLE로 시간을 한 번도 받지 못하면
            // 스케줄을 절대 실행하지 않는다. 연결될 때마다(재연결 포함) 현재
            // 시각을 보내 그 조건을 다시 채워준다. 스케줄 목록 자체는 더 이상
            // 여기서 파이로 밀어붙이지 않는다 — 파이(state.json)가 진짜 주체이고,
            // 최신 목록은 handleDeviceSchedules(Read/Notify)로 받아온다.
            if (isConnected) {
                bleManager.syncTimeToDevice();
                // 파이에 아직 반영되지 않은 스케줄 편집(전송 실패/끊긴 동안의 편집)이
                // 있으면 파이 목록을 따르기 전에 앱 목록을 다시 보낸다. 그동안 오는 파이
                // 목록은 handleDeviceSchedules가 세대 번호로 무시한다.
                if (scheduleEditGenerationRef.current !== scheduleSyncedGenerationRef.current) {
                    pushSchedulesToDevice().then((ok) => {
                        if (!ok) console.warn('[BlindContext] 재연결 후 스케줄 재전송 실패');
                    });
                }
            } else {
                // 다음 연결의 파이 목록을 받기 전까지는 저장 여부를 모른다.
                deviceSavedSlotsRef.current = null;
                if (presetSaveWaiterRef.current) {
                    // 저장 결과를 기다리던 중 끊김 -- 파이는 계속 진행하므로 요청 정보는
                    // 그대로 두고, 다시 연결되면 handleDevicePresets가 결과를 알려준다.
                    presetSaveWaiterRef.current(null);
                }
            }
        };

        // 기다리는 화면이 없을 때(저장 중 끊겼다가 재연결, 앱 재시작) 파이가 보낸
        // 목록에서 남아 있는 저장 요청의 결과를 찾아 한 번 알려준다.
        const reportDeferredPresetSave = (saveResults: DevicePresetSaveResults) => {
            const pending = pendingPresetSaveRef.current;
            if (!pending) return;
            const result = saveResults[pending.slot];
            if (result && result.req === pending.req && result.status === 'pending') return;  // 아직 진행 중
            storePendingPresetSave(null);
            const label = pending.name ? `'${pending.name}' 프리셋` : `프리셋 ${pending.slot}`;
            if (result && result.req === pending.req && result.status === 'ok') {
                Alert.alert('프리셋 저장 완료', `${label}이(가) 기기에 저장되었습니다.`);
            } else if (result && result.req === pending.req) {
                Alert.alert('프리셋 저장 실패', `${label}: ${describePresetSaveFailure(result.reason)}`);
            } else {
                // 파이에 이 요청의 기록이 없다 -- 요청이 전달되지 않았거나 다른 저장이 덮어썼다.
                Alert.alert('프리셋 저장 확인 불가', `${label}의 저장 결과를 기기에서 찾지 못했어요. 프리셋 내용을 확인해 주세요.`);
            }
        };

        // 파이(main.py)가 Read/Notify로 보내주는 프리셋 값을 앱 상태에 반영한다.
        // 위치는 항상 덮어쓴다(파이가 진짜 주체). 이름/아이콘도 이제 파이가
        // 알고 있지만(on_preset_write로 앱이 써준 값), 파이가 빈 문자열을
        // 보내면(한 번도 이름/아이콘을 저장한 적 없는 슬롯 -- 예: 리모컨으로만
        // 저장된 프리셋) 로컬 값을 그대로 유지한다 -- 안 그러면 "아침" 같은
        // 기본 이름이 빈 문자열로 지워져 버린다. 아직 파이에 위치가 저장된
        // 적 없는 슬롯(saved=false)은 로컬 값을 그대로 유지.
        const handleDevicePresets = (devicePresets: DevicePresets, saveResults: DevicePresetSaveResults) => {
            deviceSavedSlotsRef.current = new Set(
                [1, 2, 3].filter((slot) => devicePresets[slot] != null)
            );
            const merged = presetsRef.current.map((p) => {
                const dev = devicePresets[p.id];
                if (!dev) return p;
                return {
                    ...p,
                    upperPosition: dev.upperPosition,
                    lowerFramePosition: dev.lowerFramePosition,
                    lowerBlindPosition: dev.lowerBlindPosition,
                    ...(dev.name ? { name: dev.name } : {}),
                    ...(dev.icon ? { icon: dev.icon } : {}),
                };
            });
            presetsRef.current = merged;
            dispatch({ type: 'SET_PRESETS', payload: merged });
            AsyncStorage.setItem(STORAGE_KEYS.PRESETS, JSON.stringify(merged)).catch((e) =>
                console.error('[BlindContext] 프리셋(파이 동기화) 저장 실패', e)
            );

            const pending = pendingPresetSaveRef.current;
            if (!pending) return;
            if (presetSaveWaiterRef.current) {
                // 저장 화면이 기다리는 중 -- 이 요청의 상태만 넘긴다. 다른 req의 결과는
                // 요청보다 먼저 출발한 오래된 목록일 수 있어 무시한다(시간 제한이 따로 있다).
                const result = saveResults[pending.slot];
                if (result && result.req === pending.req) presetSaveWaiterRef.current(result);
            } else {
                reportDeferredPresetSave(saveResults);
            }
        };

        // 파이(state.json)가 Read/Notify로 보내주는 스케줄 전체 목록을 앱 상태에
        // 그대로 반영한다. 스케줄의 진짜 주체는 파이라 프리셋과 달리 부분 병합
        // 없이 완전히 덮어쓴다 — 여러 명이 각자 폰으로 접속해도 항상 파이에
        // 실제로 저장된 최신 목록을 보게 하기 위함이다.
        const handleDeviceSchedules = (deviceSchedules: Schedule[]) => {
            // 아직 파이에 반영 완료 확인 안 된 로컬 편집이 남아있으면(세대 번호가
            // 다르면) 이 Notify는 무시한다 — persistSchedules의 세대 번호 주석 참고.
            // 그 편집이 결국 처리되면 자기 응답으로 다시 이 리스너가 불려서
            // 최신 상태가 반영된다.
            if (scheduleEditGenerationRef.current !== scheduleSyncedGenerationRef.current) return;
            schedulesRef.current = deviceSchedules;
            dispatch({ type: 'SET_SCHEDULES', payload: deviceSchedules });
            AsyncStorage.setItem(STORAGE_KEYS.SCHEDULES, JSON.stringify(deviceSchedules)).catch((e) =>
                console.error('[BlindContext] 스케줄(파이 동기화) 저장 실패', e)
            );
        };

        // 파이가 실시간(변화가 있을 때마다)으로 보내주는 실제 위치(raw)를 반영한다.
        // 앱이 명령을 보낸 직후 낙관적으로 표시해둔 값과, 아직 모터가 이동 중이거나
        // (약 20초 소요) RF 리모컨으로 조작된 경우의 실제
        // 값이 다를 수 있는데, 이 채널이 그 차이를 진짜 값으로 맞춰준다. 단, 방금
        // 사용자가 직접 슬라이더를 조작한 축은 LIVE_SYNC_GRACE_MS 동안 파이 값으로
        // 덮어쓰지 않는다 — 그렇지 않으면 드래그 도중 슬라이더가 뒤로 튕기는 것처럼
        // 보인다(아직 파이가 목표에 도달하기 전의 중간값이 날아오기 때문).
        const handleDeviceLivePosition = (pos: DeviceLivePosition) => {
            const now = Date.now();
            const next = { ...positionsRef.current };
            let changed = false;

            // Home 화면(VisualBlindPreview)은 낙관적 값 없이 파이의 실시간 위치를
            // 그대로 따라간다 — 그래서 아래 유예 시간 게이팅과 무관하게 sensors.*에
            // 항상(매번) 반영한다.
            dispatch({
                type: 'SET_SENSOR_DATA',
                payload: {
                    upperPosition: pos.upperPosition,
                    lowerFramePosition: pos.lowerFramePosition,
                    lowerBlindPosition: pos.lowerBlindPosition,
                },
            });

            if (now - lastLocalEditRef.current.upper >= LIVE_SYNC_GRACE_MS) {
                dispatch({ type: 'SET_UPPER_POSITION', payload: pos.upperPosition });
                next.upperPosition = pos.upperPosition;
                changed = true;
            }
            if (now - lastLocalEditRef.current.lowerFrame >= LIVE_SYNC_GRACE_MS) {
                dispatch({ type: 'SET_LOWER_FRAME_POSITION', payload: pos.lowerFramePosition });
                next.lowerFramePosition = pos.lowerFramePosition;
                changed = true;
            }
            if (now - lastLocalEditRef.current.lowerBlind >= LIVE_SYNC_GRACE_MS) {
                dispatch({ type: 'SET_LOWER_BLIND_POSITION', payload: pos.lowerBlindPosition });
                next.lowerBlindPosition = pos.lowerBlindPosition;
                changed = true;
            }

            if (changed) {
                positionsRef.current = next;
                savePositionsDebounced();
            }
        };

        bleManager.addConnectionListener(handleConnectionChange);
        bleManager.addPresetDataListener(handleDevicePresets);
        bleManager.addLivePositionListener(handleDeviceLivePosition);
        bleManager.addScheduleDataListener(handleDeviceSchedules);

        const loadSavedState = async () => {
            try {
                const [pos, pre, sch, set, pendingSave] = await Promise.all([
                    AsyncStorage.getItem(STORAGE_KEYS.BLIND_POSITIONS),
                    AsyncStorage.getItem(STORAGE_KEYS.PRESETS),
                    AsyncStorage.getItem(STORAGE_KEYS.SCHEDULES),
                    AsyncStorage.getItem(STORAGE_KEYS.SETTINGS),
                    AsyncStorage.getItem(STORAGE_KEYS.PENDING_PRESET_SAVE),
                ]);

                // 앱이 꺼지기 전에 보낸 저장 요청의 결과를 아직 못 받았으면, 연결된 뒤
                // 파이가 보내는 프리셋 목록에서 확인한다(아래 연결 시작보다 먼저 읽어 둔다).
                if (pendingSave && !pendingPresetSaveRef.current) {
                    try {
                        const parsed = JSON.parse(pendingSave);
                        if (typeof parsed?.req === 'number' && typeof parsed?.slot === 'number') {
                            pendingPresetSaveRef.current = {
                                req: parsed.req,
                                slot: parsed.slot,
                                name: typeof parsed.name === 'string' ? parsed.name : '',
                            };
                        }
                    } catch {
                        storePendingPresetSave(null);
                    }
                }

                if (pos) {
                    const parsed = JSON.parse(pos);
                    positionsRef.current = parsed;
                    dispatch({ type: 'LOAD_SAVED_STATE', payload: { positions: parsed } });
                }
                if (pre) {
                    dispatch({ type: 'SET_PRESETS', payload: JSON.parse(pre) });
                }
                if (sch) {
                    const parsed: Schedule[] = JSON.parse(sch);
                    if (Array.isArray(parsed)) {
                        schedulesRef.current = parsed;
                        dispatch({ type: 'SET_SCHEDULES', payload: parsed });
                    }
                }

                let loadedSettings = defaultSettings;
                if (set) {
                    const parsed = JSON.parse(set);
                    loadedSettings = { ...defaultSettings, ...parsed };
                    dispatch({ type: 'SET_SETTINGS', payload: loadedSettings });
                }
                settingsRef.current = loadedSettings;

                // ⚠️ 알림 권한(expo-notifications)과 블루투스 권한(PermissionsAndroid)은
                // 서로 다른 네이티브 모듈이 각자 시스템 권한 다이얼로그를 띄운다.
                // Android는 한 번에 하나의 권한 다이얼로그만 처리할 수 있어서,
                // 둘을 동시에(await 없이) 요청하면 최초 설치 후 첫 실행에서 하나가
                // 조용히 무시되는 문제가 있었다. await로 순서를 보장한다.
                if (loadedSettings.notifications) {
                    await ensureNotificationPermission();
                }
                // 자동 연결이 켜져 있을 때만 앱 시작과 동시에 스캔한다. 이때 못 붙거나
                // 나중에 끊겨도 bleManager가 연결될 때까지 다시 시도한다.
                // 꺼져 있으면 홈 화면의 "다시 연결" 버튼으로 수동 연결.
                bleManager.setAutoReconnect(loadedSettings.autoConnect);
                if (loadedSettings.autoConnect) {
                    bleManager.connectToDevice('IoTSBC');
                }
            } catch (e) {
                console.error(e);
                // 설정을 못 읽었으면 기본값(자동연결 on) 대로 동작
                bleManager.setAutoReconnect(true);
                bleManager.connectToDevice('IoTSBC');
            }
        };

        loadSavedState();

        return () => {
            bleManager.removeConnectionListener(handleConnectionChange);
            bleManager.removePresetDataListener(handleDevicePresets);
            bleManager.removeLivePositionListener(handleDeviceLivePosition);
            bleManager.removeScheduleDataListener(handleDeviceSchedules);
            bleManager.disconnect();
        };
    }, []);

    const savePositionsDebounced = useCallback(() => {
        if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = setTimeout(async () => {
            await AsyncStorage.setItem(STORAGE_KEYS.BLIND_POSITIONS, JSON.stringify(positionsRef.current));
            console.log('[BlindContext] ✅ 위치 저장 완료');
        }, 500);
    }, []);

    // ==========================================
    // 모터 제어 함수 (2-Byte 바이너리 프로토콜)
    // ==========================================
    const setUpperPosition = useCallback((pos: number) => {
        // 상단 블라인드는 화면에는 "하단 프레임 기준 상대%"로 환산해서 보여준다
        // (raw ↔ 상대% 변환은 ControlScreen 참고). 여기서 raw 값을 미리 정수로
        // 반올림해버리면, 화면에 표시할 때 상대%로 다시 한 번 반올림하면서
        // 두 번 반올림이 겹쳐 "25를 입력했는데 26으로 보임" 같은 오차가 생긴다.
        // 실제 하드웨어(BLE 1바이트 프로토콜)는 정수만 받으므로, 반올림은
        // 값을 내보내는 이 지점 한 번만 하고 앱 내부 상태는 소수 그대로 둔다.
        const val = Math.max(0, Math.min(100, pos));
        dispatch({ type: 'SET_UPPER_POSITION', payload: val });
        positionsRef.current.upperPosition = val;
        lastLocalEditRef.current.upper = Date.now();
        savePositionsDebounced();
        bleManager.sendCommand(CMD.UPPER, Math.round(val));  // [0x01, val]
    }, [savePositionsDebounced]);

    const setLowerFramePosition = useCallback((pos: number) => {
        const val = Math.round(pos);
        dispatch({ type: 'SET_LOWER_FRAME_POSITION', payload: val });
        positionsRef.current.lowerFramePosition = val;
        lastLocalEditRef.current.lowerFrame = Date.now();
        savePositionsDebounced();
        bleManager.sendCommand(CMD.LOWER_F, val);  // [0x02, val]
    }, [savePositionsDebounced]);

    const setLowerBlindPosition = useCallback((pos: number) => {
        const val = Math.round(pos);
        dispatch({ type: 'SET_LOWER_BLIND_POSITION', payload: val });
        positionsRef.current.lowerBlindPosition = val;
        lastLocalEditRef.current.lowerBlind = Date.now();
        savePositionsDebounced();
        bleManager.sendCommand(CMD.LOWER_B, val);  // [0x03, val]
    }, [savePositionsDebounced]);

    const applyPreset = useCallback((preset: Preset): boolean => {
        // 끊긴 상태에서 실행하면 명령은 버려지는데 화면 위치만 프리셋 값으로 바뀌어
        // 실제 기기와 어긋난 채로 남는다(끊겨 있으면 실제 위치 Notify도 오지 않음).
        if (state.blindState.connection.status !== 'connected') {
            Alert.alert('기기 연결 필요', '블라인드 기기와 연결한 뒤 다시 시도해주세요.');
            return false;
        }
        // 파이는 위치가 저장된 적 없는 슬롯을 실행하지 않는다(main.py preset_saved_positions).
        // 파이 목록을 아직 못 받았으면(null) 판단하지 않고 그대로 보낸다.
        const savedSlots = deviceSavedSlotsRef.current;
        if (savedSlots && !savedSlots.has(preset.id)) {
            Alert.alert('저장되지 않은 프리셋', '이 프리셋은 아직 기기에 저장되지 않았어요. 프리셋 화면의 편집에서 저장해주세요.');
            return false;
        }
        dispatch({ type: 'APPLY_PRESET', payload: preset });
        positionsRef.current = {
            upperPosition: preset.upperPosition,
            lowerFramePosition: preset.lowerFramePosition,
            lowerBlindPosition: preset.lowerBlindPosition,
        };
        const editedAt = Date.now();
        lastLocalEditRef.current = { upper: editedAt, lowerFrame: editedAt, lowerBlind: editedAt };
        savePositionsDebounced();
        // 위치 3개를 직접 보내는 대신 CMD_PRESET_EXEC(슬롯 번호)를 보낸다.
        // 리모컨의 프리셋 버튼과 완전히 같은 동작이 되도록 — 파이에 저장된 값을
        // 파이 자신이 실행하게 하는 것이라, 앱이 들고 있는 값이 파이와 어긋나 있어도
        // (예: 다른 경로로 파이 프리셋이 바뀐 직후) 실제로 움직이는 위치는 항상 정확하다.
        bleManager.sendCommand(CMD.PRESET_EXEC, preset.id);
        return true;
    }, [savePositionsDebounced, state.blindState.connection.status]);

    const updatePreset = useCallback(async (preset: Preset) => {
        dispatch({ type: 'UPDATE_PRESET', payload: preset });
        presetsRef.current = presetsRef.current.map(p => p.id === preset.id ? preset : p);
        await AsyncStorage.setItem(STORAGE_KEYS.PRESETS, JSON.stringify(presetsRef.current));
        // 이름/아이콘은 파이가 모르는 앱 전용 정보라, 파이에도 저장해둬야 다른
        // 폰이 나중에 연결했을 때 같은 이름/아이콘을 이어받을 수 있다. BLE가
        // 끊겨 있으면 bleManager가 조용히 실패를 삼키므로 별도 처리 없이 그냥
        // 시도만 한다 -- 로컬에는 이미 저장됐으니 실패해도 이 폰에서는 문제
        // 없고, 다음에 이 화면에서 다시 저장하면 그때 재시도된다.
        bleManager.syncPresetInfoToDevice([{ id: preset.id, name: preset.name, icon: preset.icon || '' }]);
    }, []);

    // ==========================================
    // 스케줄
    // ==========================================
    const persistSchedules = useCallback(async (next: Schedule[]) => {
        schedulesRef.current = next;
        dispatch({ type: 'SET_SCHEDULES', payload: next });
        // 이 편집이 파이에 실제로 반영 완료되기 전까지는(아래 세대 번호가 다시
        // 같아지기 전까지는) 파이가 보내는 Notify를 무시한다 — handleDeviceSchedules 참고.
        const myGeneration = ++scheduleEditGenerationRef.current;
        try {
            await AsyncStorage.setItem(STORAGE_KEYS.SCHEDULES, JSON.stringify(next));
        } catch (e) {
            console.error('[BlindContext] 스케줄 저장 실패', e);
        }
        // 파이가 연결되어 있으면 바뀐 스케줄 전체 목록을 반영한다 — 그래야 앱이
        // 꺼져 있거나 BLE가 끊긴 동안에도 파이가 최신 스케줄로 동작한다.
        //
        // 실제 전송은 디바운스해서(BLE 트래픽을 줄이려는 것일 뿐, 정확성은
        // 위 세대 번호가 보장한다) 짧은 시간 안에 더 이상 안 바뀌면 마지막
        // 상태 하나로 한 번만 보낸다.
        //
        // 전송에 실패하면 "동기화 완료"로 표시하지 않는다 -- 예전에는 실패해도 완료로
        // 처리해서, 재연결 때 파이의 예전 목록이 이 편집을 덮어써 스케줄이 사라졌다.
        // 실패한 편집은 다시 연결될 때 handleConnectionChange가 다시 보낸다.
        // (끊긴 상태의 편집도 같은 방식으로 재연결 때 보낸다.)
        if (state.blindState.connection.status === 'connected') {
            if (scheduleSyncTimeoutRef.current) clearTimeout(scheduleSyncTimeoutRef.current);
            scheduleSyncTimeoutRef.current = setTimeout(async () => {
                scheduleSyncTimeoutRef.current = null;
                const ok = await pushSchedulesToDevice();
                // 전송하는 동안 더 최신 편집이 생겼으면 그 편집의 타이머가 다시 보내므로 안내하지 않는다.
                if (!ok && myGeneration === scheduleEditGenerationRef.current) {
                    Alert.alert(
                        '스케줄 반영 실패',
                        '스케줄을 기기에 보내지 못했어요. 다시 연결되면 자동으로 다시 보낼게요.'
                    );
                }
            }, 400);
        }
    }, [state.blindState.connection.status, pushSchedulesToDevice]);

    /**
     * 프리셋 편집 화면에서 "저장"을 눌렀을 때 호출한다.
     *
     * 요청 하나(슬롯, 목표 위치, 이름, 아이콘)만 보내고, 나머지는 파이가 끝까지
     * 처리한다: 목표로 이동 → 세 축이 모두 멈출 때까지 대기 → 실제 위치가 목표와
     * 맞는지 확인 → 위치+이름+아이콘을 한 번에 저장. 예전처럼 앱이 이동 시간을
     * 추정해 기다렸다가 CMD_PRESET_SAVE를 보내지 않으므로, 이동이 늦거나 중간에
     * 다른 조작이 끼어들어도 엉뚱한 위치가 저장되지 않는다.
     *
     * 진행 중 BLE가 끊겨도 파이는 계속 진행한다. 요청 정보(req)를 AsyncStorage에
     * 남겨 두고, 다시 연결됐을 때 파이가 보내는 saveResult로 결과를 알려준다.
     * 이름/아이콘/위치는 파이가 저장에 성공했을 때만 바뀐다(실패하면 기존 프리셋 그대로).
     */
    const savePresetToDevice = useCallback((preset: Preset): Promise<PresetSaveOutcome> => {
        if (state.blindState.connection.status !== 'connected') {
            return Promise.resolve({ status: 'not_connected' });
        }

        const req = (Math.floor(Math.random() * 0xfffffffe) + 1) >>> 0;  // 1 ~ 2^32-1
        const name = preset.name;
        storePendingPresetSave({ req, slot: preset.id, name });
        console.log(`[BlindContext] 💾 프리셋 ${preset.id} 저장 요청 (req=${req})`);

        return new Promise<PresetSaveOutcome>((resolve) => {
            let acked = false;
            let finished = false;
            const timers: ReturnType<typeof setTimeout>[] = [];

            // keepPending: 파이가 아직 진행 중일 수 있어 결과를 나중에 알려줘야 하는 경우
            const finish = (outcome: PresetSaveOutcome, keepPending: boolean) => {
                if (finished) return;
                finished = true;
                timers.forEach(clearTimeout);
                if (presetSaveWaiterRef.current === waiter) presetSaveWaiterRef.current = null;
                if (!keepPending && pendingPresetSaveRef.current?.req === req) storePendingPresetSave(null);
                resolve(outcome);
            };

            const waiter = (result: DevicePresetSaveResult | null) => {
                if (result === null) {
                    finish({ status: 'disconnected' }, true);
                    return;
                }
                if (result.req !== req) return;
                if (result.status === 'pending') {
                    acked = true;
                    return;
                }
                finish(result.status === 'ok' ? { status: 'ok' } : { status: 'failed', reason: result.reason }, false);
            };
            presetSaveWaiterRef.current = waiter;

            timers.push(setTimeout(() => {
                if (!acked) finish({ status: 'no_ack' }, false);
            }, PRESET_SAVE_ACK_TIMEOUT_MS));
            timers.push(setTimeout(() => finish({ status: 'timeout' }, true), PRESET_SAVE_RESULT_TIMEOUT_MS));

            bleManager.requestPresetSave({
                req,
                slot: preset.id,
                upperPosition: Math.round(preset.upperPosition),
                lowerFramePosition: Math.round(preset.lowerFramePosition),
                lowerBlindPosition: Math.round(preset.lowerBlindPosition),
                name,
                icon: preset.icon || '',
            }).then((sent) => {
                // 쓰기 실패여도 파이가 이미 받았을 수 있다(응답만 유실). 그 경우 pending이 먼저 온다.
                if (!sent && !acked) finish({ status: 'send_failed' }, false);
            });
        });
    }, [state.blindState.connection.status, storePendingPresetSave]);

    // 추가·편집·켜기/끄기한 예약에는 revision(편집 시각)을 붙여 보낸다 -- 파이는 revision이
    // 커진 예약만 새 편집으로 반영하고, 나머지는 저장된 상태를 그대로 둔다(types의 Schedule 참고).
    const addSchedule = useCallback((schedule: Omit<Schedule, 'id'>) => {
        const created: Schedule = { ...schedule, id: createScheduleId(), revision: Date.now() };
        persistSchedules([...schedulesRef.current, created]);
        return created;
    }, [persistSchedules]);

    const updateSchedule = useCallback((schedule: Schedule) => {
        persistSchedules(schedulesRef.current.map((s) => (s.id === schedule.id ? { ...schedule, revision: Date.now() } : s)));
    }, [persistSchedules]);

    const deleteSchedule = useCallback((id: string) => {
        persistSchedules(schedulesRef.current.filter((s) => s.id !== id));
    }, [persistSchedules]);

    const toggleSchedule = useCallback((id: string) => {
        persistSchedules(schedulesRef.current.map((s) => {
            if (s.id !== id) return s;
            const revision = Date.now();
            return { ...s, enabled: !s.enabled, revision };
        }));
    }, [persistSchedules]);

    // ⚠️ 예전엔 여기서 앱이 15초마다 로컬 스케줄 목록을 스스로 체크하고 실행까지
    // 했었다("스케줄 러너"). 스케줄 실행 주체를 파이(main.py의 schedule_loop)로
    // 옮긴 뒤에도 이 로직이 안 지워지고 남아있었는데, 파이가 이미 실행/저장한
    // 스케줄을 앱이 자기 로컬 사본 기준으로 또 실행하고 또 Write로 되돌려
    // 보내는 이중 실행 및 경합(방금 편집/파이가 보낸 최신 값을 앱이 낡은
    // 로컬 값으로 덮어써버리는 문제)의 원인이었다. 실행은 이제 전적으로
    // 파이가 담당하므로 앱 쪽 타이머는 제거한다.

    // 정지 실패 경고가 떠 있는 동안에는 같은 경고를 또 띄우지 않는다(정지를 연달아 누른 경우).
    const stopAlertVisibleRef = useRef(false);

    const stopAll = useCallback(async (): Promise<boolean> => {
        console.log('[BlindContext] 🛑 모든 블라인드 정지');
        for (let attempt = 1; attempt <= STOP_SEND_ATTEMPTS; attempt++) {
            if (await bleManager.sendCommand(CMD.STOP, 0)) return true;  // [0x00, 0x00]
            console.warn(`[BlindContext] 정지 명령 전송 실패 (${attempt}/${STOP_SEND_ATTEMPTS})`);
            if (attempt < STOP_SEND_ATTEMPTS) {
                await new Promise<void>((resolve) => setTimeout(resolve, STOP_RETRY_DELAY_MS));
            }
        }
        if (!stopAlertVisibleRef.current) {
            stopAlertVisibleRef.current = true;
            Alert.alert(
                '정지 명령 실패',
                '블라인드에 정지 명령이 전달되지 않았습니다.\n블루투스 연결을 확인하고, 급하면 리모컨의 0번(긴급 정지)을 누르세요.',
                [{ text: '확인', onPress: () => { stopAlertVisibleRef.current = false; } }]
            );
        }
        return false;
    }, []);

    // ==========================================
    // 설정
    // ==========================================
    const updateSettings = useCallback((patch: Partial<AppSettings>) => {
        const next = { ...settingsRef.current, ...patch };
        settingsRef.current = next;
        dispatch({ type: 'SET_SETTINGS', payload: next });
        AsyncStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(next)).catch((e) =>
            console.error('[BlindContext] 설정 저장 실패', e)
        );
        // 알림을 새로 켰다면 그 자리에서 권한을 요청한다
        if (patch.notifications) {
            ensureNotificationPermission();
        }
        // 자동 연결을 바꾸면 재연결 동작도 바로 맞춘다. 켰는데 연결이 안 돼 있으면 지금 시도한다.
        if (patch.autoConnect !== undefined) {
            bleManager.setAutoReconnect(patch.autoConnect);
            if (patch.autoConnect && !bleManager.getConnectedDevice()) {
                bleManager.connectToDevice('IoTSBC');
            }
        }
    }, []);

    const getConnectedDeviceInfo = useCallback(() => {
        return bleManager.getConnectedDevice();
    }, []);

    // 설치값: 파이 Notify를 상태로 반영하고, 연결이 끊기면 "모름(null)"으로 되돌린다.
    useEffect(() => {
        const handleInstallConfig = (config: DeviceInstallConfig) => {
            setInstallConfig(config);
            const waiter = installWaiterRef.current;
            if (waiter && waiter(config)) installWaiterRef.current = null;
        };
        const handleConnection = (isConnected: boolean) => {
            if (isConnected) return;
            setInstallConfig(null);
            const waiter = installWaiterRef.current;
            installWaiterRef.current = null;
            waiter?.(null);
            const calibrationWaiters = calibrationWaitersRef.current;
            calibrationWaitersRef.current = [];
            calibrationWaiters.forEach((w) => w(null));
        };
        const handleCalibration = (event: CalibrationEvent) => {
            calibrationWaitersRef.current = calibrationWaitersRef.current.filter((w) => !w(event));
        };

        bleManager.addInstallConfigListener(handleInstallConfig);
        bleManager.addConnectionListener(handleConnection);
        bleManager.addCalibrationListener(handleCalibration);
        return () => {
            bleManager.removeInstallConfigListener(handleInstallConfig);
            bleManager.removeConnectionListener(handleConnection);
            bleManager.removeCalibrationListener(handleCalibration);
        };
    }, []);

    // 보정 요청 하나를 보내고, 같은 요청 타입(op)에 대한 파이 응답을 기다린다.
    const runCalibrationOp = useCallback((
        op: CalibrationEvent['op'], send: () => Promise<boolean>, timeoutMs: number,
    ): Promise<CalibrationOutcome> => {
        return new Promise<CalibrationOutcome>((resolve) => {
            let settled = false;
            const finish = (result: CalibrationOutcome) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                calibrationWaitersRef.current = calibrationWaitersRef.current.filter((w) => w !== waiter);
                resolve(result);
            };
            const waiter = (event: CalibrationEvent | null): boolean => {
                if (event === null) { finish('disconnected'); return true; }
                if (event.op !== op) return false;
                finish(event.result);
                return true;
            };
            const timer = setTimeout(() => finish('timeout'), timeoutMs);
            calibrationWaitersRef.current.push(waiter);
            send().then((sent) => { if (!sent) finish('error'); });
        });
    }, []);

    const enterCalibration = useCallback(() => runCalibrationOp(
        'enter', () => bleManager.enterCalibration(), CALIBRATION_ENTER_TIMEOUT_MS,
    ), [runCalibrationOp]);

    const setCalibrationOrigin = useCallback(() => runCalibrationOp(
        'set_origin', () => bleManager.setCalibrationOrigin(), CALIBRATION_ORIGIN_TIMEOUT_MS,
    ), [runCalibrationOp]);

    const cancelCalibration = useCallback(() => {
        bleManager.cancelCalibration();
    }, []);

    const calibrationJog = useCallback((axis: CalibrationAxis, direction: CalibrationDirection) => {
        bleManager.calibrationJog(axis, direction);
    }, []);

    const setWindowHeight = useCallback((heightMm: number): Promise<WindowHeightResult> => {
        return new Promise<WindowHeightResult>((resolve) => {
            let settled = false;
            const finish = (result: WindowHeightResult) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (installWaiterRef.current === waiter) installWaiterRef.current = null;
                resolve(result);
            };
            // 연결 직후 요청에 대한 응답처럼 "이번 변경과 무관한" Notify가 먼저 올 수
            // 있으므로, 거부/실패이거나 요청한 높이가 반영된 값일 때만 결과로 인정한다.
            const waiter = (config: DeviceInstallConfig | null): boolean => {
                if (config === null) { finish('disconnected'); return true; }
                if (config.status === 'rejected') { finish('rejected'); return true; }
                if (config.status === 'error') { finish('error'); return true; }
                if (config.status === 'ok' && config.heightMm === heightMm) { finish('ok'); return true; }
                return false;
            };
            const timer = setTimeout(() => finish('timeout'), INSTALL_CONFIG_RESPONSE_TIMEOUT_MS);

            installWaiterRef.current = waiter;
            bleManager.setWindowHeight(heightMm).then((sent) => {
                if (!sent) finish(state.blindState.connection.status === 'connected' ? 'error' : 'disconnected');
            });
        });
    }, [state.blindState.connection.status]);

    useEffect(() => {
        return () => {
            if (saveTimeoutRef.current) {
                clearTimeout(saveTimeoutRef.current);
            }
        };
    }, []);

    return (
        <BlindContext.Provider value={{
            ...state, setUpperPosition, setLowerFramePosition, setLowerBlindPosition,
            applyPreset, updatePreset, savePresetToDevice, isSavingPreset, setSavingPreset, stopAll, scanAndConnect, disconnectDevice,
            addSchedule, updateSchedule, deleteSchedule, toggleSchedule,
            updateSettings, getConnectedDeviceInfo,
            installConfig, setWindowHeight,
            enterCalibration, cancelCalibration, calibrationJog, setCalibrationOrigin,
        }}>
            {children}
        </BlindContext.Provider>
    );
}

export function useBlind() {
    const context = useContext(BlindContext);
    if (!context) throw new Error('useBlind must be used within a BlindProvider');
    return context;
}