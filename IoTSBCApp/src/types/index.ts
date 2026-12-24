// 블라인드 위치 상태 타입
export interface BlindPosition {
    position: number;        // 0-100% (0: 맨 위, 100: 맨 아래)
    targetPosition: number;  // 목표 위치
}

// 하단 블라인드 상태 (프레임 + 블라인드천 독립 제어)
export interface LowerBlindState {
    frame: BlindPosition;    // 프레임 위치 (본체 자체 상하 이동)
    blind: BlindPosition;    // 블라인드 천 위치 (블라인드 승강)
}

// 연결 상태 타입
export interface ConnectionState {
    status: 'connected' | 'disconnected' | 'connecting';
}

// 센서 데이터 타입
export interface SensorData {
    upperPosition: number;   // 엔코더 위치값
    lowerFramePosition: number;
    lowerBlindPosition: number;
}

// 전체 블라인드 상태
export interface BlindState {
    upperBlind: BlindPosition;      // 상단 블라인드
    lowerBlind: LowerBlindState;    // 하단 블라인드 (프레임 + 천)
    connection: ConnectionState;
    sensors: SensorData;
}

// 프리셋 타입 (최대 3개)
export interface Preset {
    id: number;                     // 1, 2, 3
    name: string;                   // 프리셋 이름 (예: 아침, 낮, 밤)
    upperPosition: number;          // 상단 블라인드 위치
    lowerFramePosition: number;     // 하단 프레임 위치
    lowerBlindPosition: number;     // 하단 블라인드 천 위치
    icon?: string;                  // 아이콘 이름
}

// 스케줄 타입
export interface Schedule {
    id: string;
    name: string;
    enabled: boolean;
    time: string;                   // HH:MM 형식
    days: number[];                 // 0-6 (일-토)
    presetId: number;               // 실행할 프리셋
    // 앱에서 이 예약을 추가·편집·켜기/끄기한 시각(epoch ms). 파이는 저장된 값보다 큰
    // revision이 오면 새 편집으로 반영한다(main.py on_schedule_write). 파이가 보내주는
    // 목록에는 없어서, 동기화된 뒤에는 비어 있다.
    revision?: number;
}

// 앱 설정 타입
export interface AppSettings {
    notifications: boolean;   // 스케줄 실행 / 연결 상태 변경 시 알림
    autoConnect: boolean;     // 앱 시작 시 자동으로 기기에 연결
    darkMode: boolean;        // 어두운 테마 사용 여부
}

// 제어 명령 타입
export interface BlindCommand {
    type: 'move' | 'stop' | 'preset' | 'home';
    target: 'upper' | 'lowerFrame' | 'lowerBlind' | 'all';
    value?: number;                 // move 시 목표 위치
    presetId?: number;              // preset 사용 시
}

// 내비게이션 타입
export type RootTabParamList = {
    Home: undefined;
    Control: undefined;
    Preset: undefined;
    Schedule: undefined;
    Settings: undefined;
};

export type RootStackParamList = {
    MainTabs: undefined;
    Calibration: undefined;   // 위치 오차 보정(원점 재설정)
};
