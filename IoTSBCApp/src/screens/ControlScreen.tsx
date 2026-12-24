import React, { useState, useRef, useMemo, useEffect, useCallback } from 'react';
import {
    View, Text, StyleSheet, ScrollView, TouchableOpacity, AppState,
} from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useBlind } from '../context/BlindContext';
import { Preset } from '../types';
import { Header, StopButton, VisualBlindControl } from '../components';
import { spacing, borderRadius, typography, ThemeColors } from '../styles/theme';
import { useThemeColors } from '../hooks/useTheme';

/* ─── 위치 입력 행 컴포넌트 ──────────────────────────────────────── */
interface PositionRowProps {
    label: string;
    /** 화면에 표시할 % 값 (display 기준, = 목표값) */
    displayValue: number;
    /** 파이가 실시간으로 보고하는 실제(현재) 위치 % -- 있으면 바 위에 흰색
     *  마커로 표시해서 목표값과 실제 진행 상황을 함께 보여준다. */
    liveValue?: number;
    color: string;
    /** 위/아래 버튼 한 틱(delta)만큼 이동 -- raw 값 처리(충돌 포함)는 부모가 담당 */
    onStep: (delta: number) => void;
}

// 위/아래 버튼을 계속 누르고 있을 때 한 틱마다 바뀌는 양 / 틱 주기
const STEP = 1;
const STEP_INTERVAL_MS = 100;

// 목표와 다른 곳에서 멈췄을 때 목표를 실제 위치로 맞추는 조건 (ControlScreen 본문 주석 참고)
// - 조작 후/마지막 실제 위치 변화 후 기다리는 시간: 명령 → 모터 출발 → 실제 위치
//   알림(최대 1초 간격)까지 1초 남짓 걸리므로 그보다 여유 있게 잡는다.
const RESYNC_IDLE_MS = 2000;
// 이만큼(%) 넘게 다를 때만 맞춘다 -- 하단 블라인드는 명령 해상도 때문에 도착해도
// 1% 안팎 차이가 남는다. VisualBlindControl의 화살표 표시 기준과 같은 값.
const RESYNC_TOLERANCE = 1.5;
const RESYNC_CHECK_MS = 500;

function PositionRow({ label, displayValue, liveValue, color, onStep }: PositionRowProps) {
    const colors = useThemeColors();
    const rowStyles = useMemo(() => createRowStyles(colors), [colors]);
    /* 위/아래 버튼을 꾹 누르고 있으면 떼기 전까지 onStep을 계속 호출한다.
       raw 값 추적(충돌 처리 포함)은 onStep 구현부(부모)의 책임이라 여기서는
       그냥 일정 주기로 틱만 쏴준다. */
    const stepTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

    const stopStepping = () => {
        if (stepTimerRef.current) {
            clearInterval(stepTimerRef.current);
            stepTimerRef.current = null;
        }
    };

    const startStepping = (delta: number) => {
        stopStepping();
        onStep(delta); // 짧게 탭만 해도 한 틱은 즉시 반영
        stepTimerRef.current = setInterval(() => onStep(delta), STEP_INTERVAL_MS);
    };

    useEffect(() => stopStepping, []);

    // 꾹 누르는 중에 앱이 백그라운드로 가면 손 떼는 이벤트(onPressOut)가 안 올 수도
    // 있다. 그러면 앱으로 돌아왔을 때 손을 안 대고 있어도 반복 전송이 이어지므로 멈춘다.
    useEffect(() => {
        const sub = AppState.addEventListener('change', (next) => {
            if (next !== 'active') stopStepping();
        });
        return () => sub.remove();
    }, []);

    return (
        <View style={rowStyles.container}>
            <View style={rowStyles.left}>
                <Text style={rowStyles.label}>{label}</Text>
            </View>

            {/* 숫자는 보기 전용이다. 직접 입력은 뺐다 -- 조작은 위 3D 화면과 ▲▼ 버튼으로 한다. */}
            <View style={rowStyles.valueBox}>
                <Text style={[rowStyles.valueText, { color }]}>{Math.round(displayValue)}</Text>
                <Text style={rowStyles.unit}>%</Text>
            </View>

            <View style={rowStyles.barTrack}>
                <View style={[rowStyles.barFill, { width: `${Math.min(100, displayValue)}%` as any, backgroundColor: color }]} />
                {/* 목표값(barFill, 진하게) 위에 실제 실시간 위치를 흰색 테두리
                    마커(핀)로 표시한다 -- 같은 색 반투명 오버레이는 barFill과
                    겹치면 거의 안 보여서, track보다 위아래로 살짝 삐져나오는
                    또렷한 마커로 바꿨다. 모터가 목표에 도달하기까지(최대
                    ~20초) 실제 위치가 어디인지 한눈에 보인다. */}
                {liveValue !== undefined && (
                    <View
                        style={[rowStyles.liveMarker, { left: `${Math.max(0, Math.min(100, liveValue))}%` as any, borderColor: color }]}
                        pointerEvents="none"
                    />
                )}
            </View>

            {/* 버튼 배치는 방향(▲=증가, ▼=감소)과 반대로 느껴진다는 피드백에 따라
                ▲가 -STEP(감소), ▼가 +STEP(증가)를 호출하도록 뒤집었다 -- 실제
                하드웨어 기준 "위/아래"가 화면 표시%의 증감과 반대 방향이었다. */}
            <View style={rowStyles.stepperGroup}>
                <TouchableOpacity
                    style={[rowStyles.stepperButton, { backgroundColor: color + '18' }]}
                    onPressIn={() => startStepping(-STEP)}
                    onPressOut={stopStepping}
                    activeOpacity={0.7}
                >
                    <MaterialCommunityIcons name="chevron-up" size={22} color={color} />
                </TouchableOpacity>
                <TouchableOpacity
                    style={[rowStyles.stepperButton, { backgroundColor: color + '18' }]}
                    onPressIn={() => startStepping(STEP)}
                    onPressOut={stopStepping}
                    activeOpacity={0.7}
                >
                    <MaterialCommunityIcons name="chevron-down" size={22} color={color} />
                </TouchableOpacity>
            </View>
        </View>
    );
}

function createRowStyles(colors: ThemeColors) {
    return StyleSheet.create({
        container: { flexDirection: 'row', alignItems: 'center', paddingVertical: 10, gap: 8 },
        left: { width: 76 },
        label: { fontSize: 12, fontWeight: '600', color: colors.text, flexShrink: 1 },
        valueBox: {
            flexDirection: 'row', alignItems: 'center',
            backgroundColor: colors.surfaceVariant, borderRadius: 10,
            paddingHorizontal: 10, paddingVertical: 5,
            minWidth: 72, borderWidth: 1.5, borderColor: 'transparent',
        },
        valueText: { fontSize: 16, fontWeight: '700', minWidth: 30, textAlign: 'right' },
        unit: { fontSize: 13, fontWeight: '600', color: colors.textSecondary, marginLeft: 2 },
        barTrack: { flex: 1, height: 5, backgroundColor: colors.border, borderRadius: 3, overflow: 'hidden' },
        barFill: { height: '100%', borderRadius: 3 },
        liveMarker: {
            position: 'absolute',
            top: -3, bottom: -3,
            width: 4, marginLeft: -2,
            backgroundColor: '#FFFFFF',
            borderRadius: 2,
            borderWidth: 1.5,
            shadowColor: '#000',
            shadowOffset: { width: 0, height: 1 },
            shadowOpacity: 0.25,
            shadowRadius: 2,
            elevation: 2,
        },
        stepperGroup: { flexDirection: 'row', gap: 6 },
        stepperButton: { width: 34, height: 34, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
    });
}

/* ─── 메인 화면 ─────────────────────────────────────────────────── */
export default function ControlScreen() {
    const colors = useThemeColors();
    const styles = useMemo(() => createStyles(colors), [colors]);
    const insets = useSafeAreaInsets();
    const {
        blindState, presets,
        setUpperPosition, setLowerFramePosition, setLowerBlindPosition,
        applyPreset,
    } = useBlind();

    const { upperBlind, lowerBlind, connection, sensors } = blindState;
    const [scrollEnabled, setScrollEnabled] = useState(true);
    const navigation = useNavigation<any>();

    /* ── 위/아래 버튼을 연타/꾹 누르는 동안 최신 raw 값을 추적 ──────────
       VisualBlindControl(PanResponder)의 latestXxxPos 패턴과 동일하다 --
       클로저에 갇힌 stale한 state 대신, 렌더마다 갱신되는 ref를 읽어야
       100ms 간격 연속 호출에서도 항상 최신 값을 기준으로 계산된다. */
    const latestUpperRaw = useRef(upperBlind.position);
    const latestFrameRaw = useRef(lowerBlind.frame.position);
    const latestLowerBlindPct = useRef(lowerBlind.blind.position);
    useEffect(() => { latestUpperRaw.current = upperBlind.position; }, [upperBlind.position]);
    useEffect(() => { latestFrameRaw.current = lowerBlind.frame.position; }, [lowerBlind.frame.position]);
    useEffect(() => { latestLowerBlindPct.current = lowerBlind.blind.position; }, [lowerBlind.blind.position]);

    /* ── 3D 뷰 + 숫자 패널의 "목표값" 전용 위치 — 파이의 실시간 위치 반영
       (모터 이동 중 ~20초에 걸쳐 서서히 갱신되는 값)을 따라가지 않는다.
       이 화면에 다시 들어올 때(useFocusEffect)만 blindState 기준으로
       재동기화하고, 그 뒤로는 사용자가 이 화면에서 직접 조작(숫자 패널/3D
       드래그)한 값만 반영한다 -- 모터가 목표에 도달하기까지 계속 움직이는
       게 아니라, "내가 설정한 위치"를 그대로 보여주기 위함이다. 실제
       진행 상황은 숫자 패널 바 위에 sensors.*(항상 실시간) 기준의 반투명
       오버레이로 따로 보여준다(아래 live* 값들). */
    const [visual, setVisual] = useState({
        upper: upperBlind.position,
        lowerFrame: lowerBlind.frame.position,
        lowerBlind: lowerBlind.blind.position,
    });
    // applyUpperChange/applyFrameChange/step* 등 이벤트 핸들러(특히 꾹
    // 누르기 setInterval)에서 stale한 클로저 대신 항상 최신 visual을
    // 읽기 위한 ref -- latestXxxRaw와 동일한 목적의 패턴.
    const visualRef = useRef(visual);
    useEffect(() => { visualRef.current = visual; }, [visual]);

    useFocusEffect(
        useCallback(() => {
            setVisual({
                upper: latestUpperRaw.current,
                lowerFrame: latestFrameRaw.current,
                lowerBlind: latestLowerBlindPct.current,
            });
        }, [])
    );

    /* ── 목표와 다른 곳에서 멈췄을 때 목표를 실제 위치로 맞추기 ──────────
       화면(3D 뷰/숫자)은 목표값을 보여주고 실제 위치는 화살표/흰 마커로 따로
       보여준다. 그런데 안전거리 제한·STOP·리모컨 조작 등으로 모터가 목표에
       못 가고 멈추면 목표와 화살표가 계속 어긋난 채 남고, ▲▼ 버튼도 가지 못한
       목표값 기준으로 계산된다. 그래서 다음 조건을 모두 만족하면 목표를 실제
       위치로 맞춘다(명령은 보내지 않는다, 화면만 맞춤):
       - 마지막 조작(목표 변경) 후 RESYNC_IDLE_MS 이상 지남 -- 명령을 보낸 직후
         모터가 출발하기 전(실제 위치가 아직 안 변한 상태)을 "멈춤"으로 착각하지 않게
       - 실제 위치가 RESYNC_IDLE_MS 동안 안 변함(= 모터가 멈춤)
       - 드래그 중이 아님
       - 어느 한 축이라도 목표와 RESYNC_TOLERANCE 넘게 다름
       모터가 움직이는 동안은 실제 위치가 계속 바뀌므로 이동이 길어도 목표는 유지된다. */
    const lastEditAtRef = useRef(0);
    useEffect(() => { lastEditAtRef.current = Date.now(); }, [visual]);
    const lastLiveChangeAtRef = useRef(Date.now());
    const sensorsRef = useRef(sensors);
    useEffect(() => {
        sensorsRef.current = sensors;
        lastLiveChangeAtRef.current = Date.now();
    }, [sensors.upperPosition, sensors.lowerFramePosition, sensors.lowerBlindPosition]);
    const draggingRef = useRef(false);

    useEffect(() => {
        if (connection.status !== 'connected') return;
        const timer = setInterval(() => {
            if (draggingRef.current) return;
            const now = Date.now();
            if (now - lastEditAtRef.current < RESYNC_IDLE_MS) return;
            if (now - lastLiveChangeAtRef.current < RESYNC_IDLE_MS) return;
            const live = sensorsRef.current;
            const v = visualRef.current;
            const differs = Math.abs(live.upperPosition - v.upper) > RESYNC_TOLERANCE
                || Math.abs(live.lowerFramePosition - v.lowerFrame) > RESYNC_TOLERANCE
                || Math.abs(live.lowerBlindPosition - v.lowerBlind) > RESYNC_TOLERANCE;
            if (!differs) return;
            setVisual({
                upper: live.upperPosition,
                lowerFrame: live.lowerFramePosition,
                lowerBlind: live.lowerBlindPosition,
            });
        }, RESYNC_CHECK_MS);
        return () => clearInterval(timer);
    }, [connection.status]);

    /* ── 위치 조절 패널에 보여줄 "상대 %" 값 ──────────────────────────
       예전에는 VisualBlindControl 내부의 픽셀 레이아웃(container 크기,
       BAR_HEIGHT 등)에서 비동기 콜백(onDisplayUpdate)으로 factor 값을
       받아와서 그 factor로 raw ↔ 상대% 를 변환했다. 그런데 그 factor가
       "최신 상태"로 갱신되기 전에 사용자가 입력을 커밋해버리면(예: 방금
       하단 프레임을 바꾼 직후 바로 상단 블라인드에 값을 입력하는 경우)
       stale한 factor가 쓰여서 "50을 입력했는데 22로 찍히는" 식의 버그가
       났다.
       → 화면 레이아웃과 무관하게, visual(목표값) 기준으로 직접·동기적으로
       계산한다. 상단 블라인드의 raw upperPosition은 "하단 프레임 기준
       상대%"이므로 raw = 상대% × (lowerFramePosition/100) 로 정의되고,
       이 관계는 항상 정확히 역산 가능해서(같은 공식으로 되돌리면 오차 없이
       원래 입력값이 나옴) 더 이상 layout factor가 필요 없다. */
    const upperDisplayPct = visual.lowerFrame > 0
        ? Math.min(100, Math.round((visual.upper / visual.lowerFrame) * 100))
        : 0;

    /* ── 하단 블라인드도 상단 블라인드와 동일한 패턴 -- raw(모터 자신의
       절대 전개량)는 그대로 저장/전송하고, 화면에 보여주고 입력받는 %만
       "하단 프레임 아래 남은 공간 대비 상대%"로 환산한다. 그래야 프레임
       위치와 무관하게 "지금 남은 공간을 다 채우면 100%"로 보인다 -- raw를
       그대로 보여주면 프레임이 맨 위(0%)가 아닐 때는 공간을 다 채워도
       100보다 작은 숫자(예: 70%)로 보여서 혼란스러웠다. */
    const lowerBlindSpaceBelow = 100 - visual.lowerFrame;
    const lowerBlindDisplayPct = lowerBlindSpaceBelow > 0
        ? Math.min(100, Math.round((visual.lowerBlind / lowerBlindSpaceBelow) * 100))
        : 0;

    /* ── 파이가 실시간(항상, 유예 없이)으로 보내주는 실제 위치 -- 숫자
       패널 바 위의 흰색 마커로만 쓰인다. 위 upperDisplayPct/lowerBlindDisplayPct와
       같은 공식(각각 하단 프레임 기준 상대%)으로 환산한다. */
    const liveUpperDisplayPct = sensors.lowerFramePosition > 0
        ? Math.min(100, Math.round((sensors.upperPosition / sensors.lowerFramePosition) * 100))
        : 0;
    const liveLowerFramePct = sensors.lowerFramePosition;
    const liveLowerBlindSpaceBelow = 100 - sensors.lowerFramePosition;
    const liveLowerBlindPct = liveLowerBlindSpaceBelow > 0
        ? Math.min(100, Math.round((sensors.lowerBlindPosition / liveLowerBlindSpaceBelow) * 100))
        : 0;

    /* ── 하단 블라인드는 "바닥에 닿을 때만" 관여한다 ──────────────────────
       lowerBlindPosition(raw)은 lower_body.py의 CMD_LOWER_B가 그대로 받아
       모터 자신의 절대 인코더 위치로 쓴다(target = clamp(val, 0, 100)) --
       프레임 위치와는 무관한, 모터 자체 전체 전개 범위 기준의 절대값이다.
       그래서 이 값이 새 프레임 위치에서도 여전히 다 들어가면(=바닥/새 프레임
       경계를 안 넘으면) 값을 절대 건드리지 않는다. 프레임을 올려서 공간이
       넉넉해져도 하단 블라인드 %는 그대로 유지된다 -- 프레임이 움직였다고
       매번 비례해서 다시 계산하면, 실제로는 부딪히지 않는데도 숫자가 계속
       바뀌는 것처럼 보인다. 공간이 모자라서(펼쳐진 채로 두면 새 프레임
       위치를 넘어설 때만) 정확히 새로 남은 공간(newSpaceBelow)만큼만 감아
       올린다 -- 절대값이라 100%(모터 최대 전개)로 고정해버리면 실제 필요한
       것보다 훨씬 많이 감기고, 나중에 프레임을 다시 올렸을 때도 "100%"가
       그때그때의 spaceBelow만큼 다시 펼쳐지는 것처럼 보이는(=계속 자라나
       보이는) 버그가 생긴다. raw 값이 클수록 프레임이 바닥 쪽(공간이 작음)
       이라는 전제는 main.py의 방향 판정(tgt > curr → DIR_DOWN, 즉 값이
       커질수록 아래로 이동)과 일치한다. */
    const clampLowerBlindForFrame = (lowerBlindPct: number, newFrame: number): number => {
        const newSpaceBelow = 100 - newFrame;
        if (newSpaceBelow <= 0) return 0;
        return lowerBlindPct <= newSpaceBelow ? lowerBlindPct : newSpaceBelow;
    };

    /* ── 상단 블라인드 ↔ 하단 프레임 충돌 처리 ──────────────────────────
       상단 블라인드의 raw 위치는 하단 프레임의 raw 위치를 절대 넘을 수
       없다(둘 다 같은 0~100 스케일). 한쪽이 그 경계를 넘으려 하면 넘는
       대신 반대쪽을 같이 밀어서 항상 맞닿은 채로 움직인다 -- 그래야
       상단 블라인드를 프레임 너머로 계속 밀어올릴 수 있고(프레임이 같이
       올라감), 반대로 프레임을 상단 블라인드 위치보다 위로 올리면 상단
       블라인드도 같이 말려 올라간다. 하단 블라인드는 위 clampLowerBlindForFrame
       규칙대로 필요할 때만(바닥에 닿을 때만) 같이 보정된다. */
    const applyUpperChange = (nextUpperRaw: number) => {
        const frame = visualRef.current.lowerFrame;
        const lowerBlindPct = visualRef.current.lowerBlind;
        const clampedUpper = Math.max(0, Math.min(100, nextUpperRaw));
        let nextFrame = frame;
        let nextLowerBlind = lowerBlindPct;
        if (clampedUpper > frame) {
            const nextLowerBlindPct = clampLowerBlindForFrame(lowerBlindPct, clampedUpper);
            setLowerFramePosition(clampedUpper);
            if (Math.abs(nextLowerBlindPct - lowerBlindPct) > 0.5) setLowerBlindPosition(nextLowerBlindPct);
            nextFrame = clampedUpper;
            nextLowerBlind = nextLowerBlindPct;
        }
        setUpperPosition(clampedUpper);
        setVisual({ upper: clampedUpper, lowerFrame: nextFrame, lowerBlind: nextLowerBlind });
    };

    const applyFrameChange = (nextFrameRaw: number) => {
        const upper = visualRef.current.upper;
        const lowerBlindPct = visualRef.current.lowerBlind;
        const clampedFrame = Math.max(0, Math.min(100, nextFrameRaw));
        let nextUpper = upper;
        if (clampedFrame < upper) {
            setUpperPosition(clampedFrame);
            nextUpper = clampedFrame;
        }
        const nextLowerBlindPct = clampLowerBlindForFrame(lowerBlindPct, clampedFrame);
        if (Math.abs(nextLowerBlindPct - lowerBlindPct) > 0.5) setLowerBlindPosition(nextLowerBlindPct);
        setLowerFramePosition(clampedFrame);
        setVisual({ upper: nextUpper, lowerFrame: clampedFrame, lowerBlind: nextLowerBlindPct });
    };

    /* ── 위/아래 버튼(꾹 누르기 포함)으로 한 틱씩 이동 ── */
    /* 상단 ▼와 본체 ▲를 동시에 꾹 누르면 둘이 만난 뒤 서로를 1%씩 밀어내며
       목표가 매 틱 왔다 갔다 해 모터가 움찔거린다. 상대 축이 반대쪽으로 눌리고
       있으면 밀어내지 않고 맞닿은 위치에서 멈춘다. */
    const lastStepRef = useRef({ upper: { delta: 0, at: 0 }, frame: { delta: 0, at: 0 } });
    const isHeld = (axis: 'upper' | 'frame', delta: number) => {
        const last = lastStepRef.current[axis];
        return last.delta === delta && Date.now() - last.at < STEP_INTERVAL_MS * 2;
    };
    /* 끝(0%/100%)에서 버튼을 계속 누르면 같은 목표가 100ms마다 반복 전송되고,
       Pi가 매번 위치 제어를 새로 시작하며 관성 오차를 되돌리느라 모터가 움찔거린다.
       clamp 후 값이 그대로면 보내지 않는다. */
    const stepUpper = (delta: number) => {
        lastStepRef.current.upper = { delta, at: Date.now() };
        const current = visualRef.current.upper;
        let next = Math.max(0, Math.min(100, current + delta));
        if (delta > 0 && isHeld('frame', -STEP)) next = Math.min(next, Math.max(current, visualRef.current.lowerFrame));
        if (next === current) return;
        applyUpperChange(next);
    };
    const stepLowerFrame = (delta: number) => {
        lastStepRef.current.frame = { delta, at: Date.now() };
        const current = visualRef.current.lowerFrame;
        let next = Math.max(0, Math.min(100, current + delta));
        if (delta < 0 && isHeld('upper', STEP)) next = Math.max(next, Math.min(current, visualRef.current.upper));
        if (next === current) return;
        applyFrameChange(next);
    };
    const stepLowerBlind = (delta: number) => {
        const current = visualRef.current.lowerBlind;
        // 화면 %는 본체 아래 남은 공간 기준이라, 실제값이 그 공간(100 - 본체)을 넘으면
        // 화면은 100%에 멈춘 채 명령만 계속 나간다. 실제 기기 한계는 이 공간보다 작으므로
        // 공간까지만 올린다. 이미 넘어 있으면 ▼는 무시하고 ▲는 공간 끝으로 바로 내려온다.
        const maxRaw = Math.max(0, 100 - visualRef.current.lowerFrame);
        const next = Math.max(0, Math.min(maxRaw, current + delta));
        if (next === current || (delta > 0 && next < current)) return;
        setLowerBlindPosition(next);
        setVisual(prev => ({ ...prev, lowerBlind: next }));
    };

    /* ── 프리셋 실행 ── 실행 명령이 실제로 나갔을 때만 3D 뷰/숫자 패널의 목표도 프리셋
       값으로 바꾼다. 안 바꾸면 화살표만 움직이고 블라인드 그림은 이전 목표에 남아 있다가
       모터가 멈춘 뒤에야(목표 보정 규칙) 맞춰진다. */
    const handlePresetPress = (preset: Preset) => {
        if (!applyPreset(preset)) return;
        setVisual({
            upper: preset.upperPosition,
            lowerFrame: preset.lowerFramePosition,
            lowerBlind: preset.lowerBlindPosition,
        });
    };

    return (
        <View style={styles.container}>
            <Header title="블라인드 제어" subtitle="상/하단 독립 제어" connection={connection} />

            <ScrollView
                style={styles.content}
                contentContainerStyle={[styles.scrollContent, { paddingBottom: insets.bottom + 80 }]}
                showsVerticalScrollIndicator={false}
                scrollEnabled={scrollEnabled}
                keyboardShouldPersistTaps="handled"
            >
                <View style={styles.sliderSection}>
                    <VisualBlindControl
                        upperPosition={visual.upper}
                        lowerFramePosition={visual.lowerFrame}
                        lowerBlindPosition={visual.lowerBlind}
                        onUpperChange={(v) => { setUpperPosition(v); setVisual(prev => ({ ...prev, upper: v })); }}
                        onLowerFrameChange={(v) => { setLowerFramePosition(v); setVisual(prev => ({ ...prev, lowerFrame: v })); }}
                        onLowerBlindChange={(v) => { setLowerBlindPosition(v); setVisual(prev => ({ ...prev, lowerBlind: v })); }}
                        onInteractionStart={() => { draggingRef.current = true; setScrollEnabled(false); }}
                        onInteractionEnd={() => { draggingRef.current = false; setScrollEnabled(true); }}
                        liveUpperPosition={connection.status === 'connected' ? sensors.upperPosition : undefined}
                        liveLowerFramePosition={connection.status === 'connected' ? sensors.lowerFramePosition : undefined}
                        liveLowerBlindPosition={connection.status === 'connected' ? sensors.lowerBlindPosition : undefined}
                    />
                </View>

                {/* 위치 조절 입력 패널 */}
                <View style={styles.positionPanel}>
                    <Text style={styles.panelTitle}>위치 조절</Text>
                    <View style={styles.panelDivider} />

                    {/* 상단 블라인드: 상단프레임↔하단프레임 공간 기준 상대% -- 색상은
                        위 시각화(VisualBlindControl)의 실제 천 색과 맞췄다:
                        상단 블라인드는 흰색에 가까운 회색(#E2E8F0) 천이지만,
                        이 패널의 %/버튼/바 색으로 그대로 쓰면 흰 배경 위에서
                        거의 안 보여서, 같은 회색 계열 중 읽히는 톤(#64748B)을 쓴다. */}
                    <PositionRow
                        label="상단 블라인드"
                        displayValue={upperDisplayPct}
                        liveValue={liveUpperDisplayPct}
                        color="#64748B"
                        onStep={stepUpper}
                    />
                    <View style={styles.rowDivider} />

                    {/* 하단 프레임: 창 내부 절대% -- 프레임 바(top/bottom body.png)의
                        짙은 네이비 톤에 맞춘 색. 이전 슬레이트(#334155)는 너무
                        어두워서 검은색처럼 보였다. */}
                    <PositionRow
                        label="하단 프레임"
                        displayValue={visual.lowerFrame}
                        liveValue={liveLowerFramePct}
                        color="#1E40AF"
                        onStep={stepLowerFrame}
                    />
                    <View style={styles.rowDivider} />

                    {/* 하단 블라인드: 하단프레임↔창 바닥 공간 기준 상대% -- 시각화의
                        연한 하늘색 천(#BAE6FD)과 같은 계열의 더 진한 톤 */}
                    <PositionRow
                        label="하단 블라인드"
                        displayValue={lowerBlindDisplayPct}
                        liveValue={liveLowerBlindPct}
                        color="#38BDF8"
                        onStep={stepLowerBlind}
                    />

                    <Text style={styles.panelHint}>
                        상·하단 블라인드는 각 구간 내 상대 비율 / 하단 프레임은 창 기준 절대 위치
                    </Text>
                </View>

                {/* 위치 오차 보정 바로가기 (설정 > 기기 설치값과 같은 화면) */}
                <TouchableOpacity
                    style={styles.calibrationLink}
                    onPress={() => navigation.navigate('Calibration')}
                    activeOpacity={0.75}
                >
                    <MaterialCommunityIcons name="crosshairs-gps" size={18} color={colors.primary} />
                    <Text style={styles.calibrationLinkText}>앱 위치가 실제와 다르면? 위치 오차 보정</Text>
                    <MaterialCommunityIcons name="chevron-right" size={18} color={colors.textSecondary} />
                </TouchableOpacity>

                {/* 프리셋 빠른 실행 */}
                <View style={styles.section}>
                    <Text style={styles.sectionTitle}>프리셋 실행</Text>
                    <View style={styles.presetRow}>
                        {presets.map((preset) => (
                            <TouchableOpacity
                                key={preset.id}
                                style={styles.presetCard}
                                onPress={() => handlePresetPress(preset)}
                                activeOpacity={0.75}
                            >
                                <MaterialCommunityIcons name={preset.icon as any} size={26} color="#6366F1" />
                                <Text style={styles.presetCardLabel}>{preset.name}</Text>
                            </TouchableOpacity>
                        ))}
                    </View>
                </View>

                {/* 긴급 정지 */}
                <StopButton style={styles.stopButton} />

                {/* 안내 카드 */}
                {/* <View style={styles.guideCard}>
                    <MaterialCommunityIcons name="information-outline" size={20} color="#6366F1" />
                    <View style={styles.guideContent}>
                        <Text style={styles.guideTitle}>제어 안내</Text>
                        <Text style={styles.guideText}>
                            • 상단 블라인드: 고정 프레임에 부착된 블라인드{'\n'}
                            • 하단 프레임: 이동형 프레임의 상하 위치{'\n'}
                            • 하단 블라인드: 하단 프레임의 블라인드 위치{'\n'}
                            • 위치 값을 탭하면 직접 숫자 입력 가능
                        </Text>
                    </View>
                </View> */}
            </ScrollView>
        </View>
    );
}

function createStyles(colors: ThemeColors) {
    return StyleSheet.create({
        container: { flex: 1, backgroundColor: colors.background },
        content: { flex: 1 },
        scrollContent: { padding: spacing.md },

        sliderSection: { marginBottom: spacing.sm },

        /* 위치 입력 패널 */
        positionPanel: {
            backgroundColor: colors.surface, borderRadius: borderRadius.lg,
            padding: spacing.md, marginBottom: spacing.md,
            shadowColor: '#000', shadowOffset: { width: 0, height: 2 },
            shadowOpacity: 0.06, shadowRadius: 8, elevation: 2,
        },
        panelTitle: { fontSize: 13, fontWeight: '700', color: colors.text, marginBottom: spacing.sm, letterSpacing: 0.3 },
        panelDivider: { height: 1, backgroundColor: colors.border, marginBottom: 2 },
        rowDivider: { height: 1, backgroundColor: colors.surfaceVariant },
        panelHint: {
            fontSize: 10, color: colors.textSecondary, marginTop: 10,
            lineHeight: 14, textAlign: 'center',
        },

        /* 프리셋 */
        section: { marginBottom: spacing.md },
        sectionTitle: { fontSize: typography.h3.fontSize, fontWeight: '600', color: colors.text, marginBottom: spacing.sm },
        presetRow: { flexDirection: 'row', gap: spacing.sm },
        presetCard: {
            flex: 1, alignItems: 'center', justifyContent: 'center',
            backgroundColor: colors.surface, borderRadius: borderRadius.lg,
            paddingVertical: 18, gap: 8,
            shadowColor: '#000', shadowOffset: { width: 0, height: 2 },
            shadowOpacity: 0.06, shadowRadius: 8, elevation: 2,
        },
        presetCardLabel: { fontSize: 12, fontWeight: '600', color: colors.text },

        /* 위치 오차 보정 바로가기 */
        calibrationLink: {
            flexDirection: 'row', alignItems: 'center', gap: spacing.sm,
            backgroundColor: colors.tintPrimaryBg, borderRadius: borderRadius.md,
            paddingVertical: spacing.sm + spacing.xs, paddingHorizontal: spacing.md, marginBottom: spacing.md,
        },
        calibrationLinkText: { flex: 1, fontSize: typography.bodySmall.fontSize, fontWeight: '600', color: colors.primary },

        /* 긴급 정지 */
        stopButton: { marginBottom: spacing.md },

        /* 안내 카드 */
        guideCard: {
            flexDirection: 'row', backgroundColor: colors.tintPrimaryBg,
            borderRadius: borderRadius.lg, padding: spacing.md, gap: spacing.sm,
        },
        guideContent: { flex: 1 },
        guideTitle: { fontSize: typography.bodySmall.fontSize, fontWeight: '600', color: '#6366F1', marginBottom: spacing.xs },
        guideText: { fontSize: typography.caption.fontSize, color: colors.textSecondary, lineHeight: 18 },
    });
}
