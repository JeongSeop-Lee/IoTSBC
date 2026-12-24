import React, { useRef, useState, useEffect, useMemo } from 'react';
import { View, StyleSheet, Text, PanResponder, LayoutChangeEvent, Image, ImageBackground, Animated, Easing } from 'react-native';
import { spacing } from '../styles/theme';
import { LinearGradient } from 'expo-linear-gradient';

interface VisualBlindControlProps {
    upperPosition: number;
    lowerFramePosition: number;
    lowerBlindPosition: number;
    onUpperChange: (val: number) => void;
    onLowerFrameChange: (val: number) => void;
    onLowerBlindChange: (val: number) => void;
    onInteractionStart?: () => void;
    onInteractionEnd?: () => void;
    /** 상단블라인드(%): 상하단프레임 사이 공간 대비 상대%, 하단프레임(%): 절대%, 하단블라인드(%): 하단프레임-창 바닥 공간 대비 상대%, upperFactor: display% → raw% 변환 계수 */
    onDisplayUpdate?: (upper: number, lowerFrame: number, lowerBlind: number, upperFactor: number) => void;
    /** 파이가 보고하는 실제(현재) 위치 -- 값 기준은 위 xxxPosition(목표)과 같다.
     *  셋 다 주면, 실제 위치가 목표와 다른 축마다 창틀 옆에 화살표로 현재 위치를 표시한다.
     *  화살표는 터치를 받지 않으므로 드래그 동작에는 영향이 없다. */
    liveUpperPosition?: number;
    liveLowerFramePosition?: number;
    liveLowerBlindPosition?: number;
}

/* ═══════════════════════════════════════════
   frame.png 내부 창 영역 인셋 (비율 기반)
   frame.png를 눈으로 보고 측정한 값.
   컨테이너 전체 크기에 대한 비율(0~1)로 정의.
   ═══════════════════════════════════════════ */
const FRAME_INSET = {
    top: 0.06,    // 상단 테두리 ~6%
    bottom: 0.06, // 하단 테두리 ~6%
    left: 0.06,   // 좌측 테두리 ~6%
    right: 0.06,  // 우측 테두리 ~6%
};

/* ═══════════════════════════════════════════
   상수
   ═══════════════════════════════════════════ */
const BAR_HEIGHT = 36; // 프레임 바(상단/하단) 두께 (px) — 이전 44에서 줄여서 더 비례 맞게

/* 실제 위치 화살표 */
const ARROW_W = 9;   // 화살표 가로(뾰족한 방향) 길이 (px)
const ARROW_H = 14;  // 화살표 세로 길이 (px)
const ARROW_OUTLINE = 2; // 배경(창틀) 위에서 잘 보이도록 두르는 흰 테두리 두께 (px)
const LIVE_ARROW_BOX_W = ARROW_W + ARROW_OUTLINE * 2; // 흰 테두리 포함 화살표 상자 크기
const LIVE_ARROW_BOX_H = ARROW_H + ARROW_OUTLINE * 3;
// 실제 위치가 목표와 이만큼(%) 넘게 다를 때만 화살표를 보여준다. 하단 블라인드는
// 명령 해상도 때문에 도착해도 1% 안팎 차이가 남으므로 그보다 조금 크게 잡는다.
const LIVE_ARROW_TOLERANCE = 1.5;
// 파이의 실제 위치 알림은 최대 1초에 한 번 오므로, 그 사이를 이 시간 동안 이어서 움직인다.
const LIVE_ARROW_MOVE_MS = 900;
const LIVE_ARROW_FADE_MS = 250;

const ARROW_COLORS = {
    upper: '#64748B',      // 제어 화면 숫자 패널의 상단 블라인드 색
    lowerFrame: '#1E40AF', // 하단 프레임 색
    lowerBlind: '#38BDF8', // 하단 블라인드 색
};

/** 창 안쪽을 가리키는 작은 삼각형 화살표 (흰 테두리 포함). 'left' = ◀, 'right' = ▶ */
const LiveArrow = ({ direction, color }: { direction: 'left' | 'right'; color: string }) => {
    const triangle = (w: number, h: number, c: string) => ({
        width: 0,
        height: 0,
        borderTopWidth: h / 2,
        borderBottomWidth: h / 2,
        borderTopColor: 'transparent',
        borderBottomColor: 'transparent',
        ...(direction === 'left'
            ? { borderRightWidth: w, borderRightColor: c }
            : { borderLeftWidth: w, borderLeftColor: c }),
    });
    const outerW = LIVE_ARROW_BOX_W;
    const outerH = LIVE_ARROW_BOX_H;
    return (
        <View style={{ width: outerW, height: outerH, alignItems: 'center', justifyContent: 'center' }}>
            <View style={[{ position: 'absolute' }, triangle(outerW, outerH, '#FFFFFF')]} />
            <View
                style={[
                    { position: 'absolute' },
                    direction === 'left' ? { right: ARROW_OUTLINE } : { left: ARROW_OUTLINE },
                    triangle(ARROW_W, ARROW_H, color),
                ]}
            />
        </View>
    );
};

/* ═══════════════════════════════════════════
   메인 컴포넌트
   ═══════════════════════════════════════════ */
export default function VisualBlindControl({
    upperPosition,
    lowerFramePosition,
    lowerBlindPosition,
    onUpperChange,
    onLowerFrameChange,
    onLowerBlindChange,
    onInteractionStart,
    onInteractionEnd,
    onDisplayUpdate,
    liveUpperPosition,
    liveLowerFramePosition,
    liveLowerBlindPosition,
}: VisualBlindControlProps) {

    /* ── 컨테이너 크기 ── */
    const containerWidth = useRef(400);
    const containerHeight = useRef(400);
    const [layoutReady, setLayoutReady] = useState(false);

    const handleLayout = (e: LayoutChangeEvent) => {
        containerWidth.current = e.nativeEvent.layout.width;
        containerHeight.current = e.nativeEvent.layout.height;
        if (!layoutReady) setLayoutReady(true);
    };

    /* ── 애니메이션 값 ── */
    const animUpperBlindH = useRef(new Animated.Value(0)).current;
    const animLowerFrameOffset = useRef(new Animated.Value(0)).current;
    const animLowerBlindH = useRef(new Animated.Value(0)).current;
    // 화면에 그리는 천 높이는 0 아래로 내려가지 않게 자른다. 스프링 애니메이션은
    // 0으로 갈 때 0을 아주 살짝(-0.0x px) 지나쳤다가 돌아오는데, 높이가 음수가 되면
    // 레이아웃에서 높이를 지정하지 않은 것으로 처리돼 천이 터치 영역(최소 32px)을
    // 꽉 채운 채 잠깐(약 0.3초) 툭 튀어나와 보였다.
    const upperBlindHeight = useMemo(
        () => animUpperBlindH.interpolate({ inputRange: [0, 1], outputRange: [0, 1], extrapolateLeft: 'clamp' }),
        [animUpperBlindH],
    );
    const lowerBlindHeight = useMemo(
        () => animLowerBlindH.interpolate({ inputRange: [0, 1], outputRange: [0, 1], extrapolateLeft: 'clamp' }),
        [animLowerBlindH],
    );

    // 드래그 중인지 여부 추적
    const isDragging = useRef(false);

    /* ── 내부 창 영역(inner window area) 계산 ── */
    const getInnerArea = () => {
        const w = containerWidth.current;
        const h = containerHeight.current;
        return {
            x: w * FRAME_INSET.left,
            y: h * FRAME_INSET.top,
            width: w * (1 - FRAME_INSET.left - FRAME_INSET.right),
            height: h * (1 - FRAME_INSET.top - FRAME_INSET.bottom),
        };
    };

    /**
     * 내부 창 영역에서 사용 가능한 높이 (= inner.height - 상단바 - 하단바에 해당하는 여유)
     * 상단바는 inner 영역 최상단에 고정, 그 아래부터 블라인드/프레임 배치.
     * 
     * 레이아웃 구조 (위에서 아래로):
     *   [상단 프레임 바]  — inner.y ~ inner.y + BAR_HEIGHT (고정)
     *   [상단 블라인드]   — 상단 바 아래부터, upperPosition% 만큼 아래로 펼쳐짐
     *   [하단 프레임 바]  — 상단 블라인드 아래 ~ inner 바닥 사이에서 lowerFramePosition%로 위치
     *   [하단 블라인드]   — 하단 프레임 바 아래부터, lowerBlindPosition% 만큼 아래로 펼쳐짐
     * 
     * "드래그 가능 영역" = inner.height - BAR_HEIGHT(상단 고정바)
     * 하단 프레임 바는 이 드래그 영역 내에서 lowerFramePosition% 위치에 놓임.
     * 상단 블라인드 최대 높이 = 하단 프레임 바 top 까지.
     * 하단 블라인드 최대 높이 = 하단 프레임 바 bottom ~ inner 바닥 까지.
     */

    /* ── 최신 position을 ref로 추적 (PanResponder 클로저 문제 해결) ── */
    const latestUpperPos = useRef(upperPosition);
    const latestLowerFramePos = useRef(lowerFramePosition);
    const latestLowerBlindPos = useRef(lowerBlindPosition);

    useEffect(() => { latestUpperPos.current = upperPosition; }, [upperPosition]);
    useEffect(() => { latestLowerFramePos.current = lowerFramePosition; }, [lowerFramePosition]);
    useEffect(() => { latestLowerBlindPos.current = lowerBlindPosition; }, [lowerBlindPosition]);

    /* ── 외부에서 position 값이 바뀔 때 애니메이션 업데이트 (드래그 중 아닐 때만) ── */
    useEffect(() => {
        if (isDragging.current) return;
        const h = containerHeight.current;
        const innerH = h * (1 - FRAME_INSET.top - FRAME_INSET.bottom);
        const dz = innerH - BAR_HEIGHT;
        const lfRange = Math.max(0, dz - BAR_HEIGHT);

        const lfOffset = (lowerFramePosition / 100) * lfRange;
        // 상단 블라인드는 하단 프레임과 같은 스케일(lfRange)을 기준으로 삼아야
        // "상단 블라인드 100% = 하단 프레임에 닿음"이 정확히 성립한다.
        const rawUpperH = (upperPosition / 100) * lfRange;
        const clampedUpperH = Math.min(rawUpperH, lfOffset);
        const spBelow = Math.max(0, dz - lfOffset - BAR_HEIGHT);
        // ⚠️ 분모를 spBelow(현재 프레임 기준 남은 공간)가 아니라 lfRange(프레임이
        // 맨 위에 있을 때의 최대 공간, 상단/프레임과 동일한 고정 스케일)로 삼는다.
        // spBelow로 나누면 lowerBlindPosition 값 자체는 안 바뀌어도, 프레임이
        // 움직여 spBelow가 변할 때마다 "현재 공간 대비 %"가 다시 해석되면서
        // 실제로는 부딪히지도 않았는데 천이 시각적으로 커졌다 작아졌다 한다.
        // lfRange는 프레임 위치와 무관한 고정값이라 이 문제가 없고, 실제로
        // 남은 공간(spBelow)보다 커질 때만 아래에서 clamp된다(= 바닥에 닿을 때만).
        const rawLowerH = (lowerBlindPosition / 100) * lfRange;
        const clampedLowerH = Math.min(rawLowerH, spBelow);

        Animated.spring(animLowerFrameOffset, { toValue: lfOffset, useNativeDriver: false, tension: 120, friction: 14 }).start();
        Animated.spring(animUpperBlindH, { toValue: clampedUpperH, useNativeDriver: false, tension: 120, friction: 14 }).start();
        Animated.spring(animLowerBlindH, { toValue: clampedLowerH, useNativeDriver: false, tension: 120, friction: 14 }).start();
    }, [upperPosition, lowerFramePosition, lowerBlindPosition, layoutReady]);

    /* ── display % 업데이트 콜백 (레이아웃 준비 후 + 값 변경 시) ── */
    useEffect(() => {
        if (!onDisplayUpdate || !layoutReady) return;
        const h = containerHeight.current;
        const innerH = h * (1 - FRAME_INSET.top - FRAME_INSET.bottom);
        const dz = Math.max(innerH - BAR_HEIGHT, 1);
        const lfRange = Math.max(dz - BAR_HEIGHT, 1);
        const lfOffset = (lowerFramePosition / 100) * lfRange;
        const upperH = Math.min((upperPosition / 100) * lfRange, lfOffset);
        const spBelow = Math.max(dz - lfOffset - BAR_HEIGHT, 0);
        const lowerH = Math.min((lowerBlindPosition / 100) * lfRange, spBelow);

        const upperDisp = lfOffset > 0 ? Math.min(100, (upperH / lfOffset) * 100) : 0;
        const lowerDisp = spBelow > 0 ? Math.min(100, (lowerH / spBelow) * 100) : 0;
        // upperFactor: display% × factor = raw upperPosition% (상단 블라인드도 이제
        // 하단 프레임과 같은 lfRange 스케일이라 factor는 단순 lowerFramePosition/100)
        const factor = lowerFramePosition / 100;

        onDisplayUpdate(Math.round(upperDisp), Math.round(lowerFramePosition), Math.round(lowerDisp), factor);
    }, [upperPosition, lowerFramePosition, lowerBlindPosition, layoutReady, onDisplayUpdate]);

    /* ── 실제 위치 화살표 ──────────────────────────────────────────────
       목표(위 xxxPosition, 화면에 그려지는 블라인드)와 별도로, 파이가 보고하는
       실제 위치를 창틀 옆 화살표로 보여준다. 위치 계산은 블라인드를 그리는
       공식과 같다(같은 lfRange 스케일, 같은 clamp). 상단 블라인드 끝/하단 블라인드
       끝은 오른쪽 창틀, 하단 프레임은 왼쪽 창틀에 둔다 -- 상단 블라인드 끝과
       하단 프레임은 안전거리만큼만 떨어져 있어서 같은 쪽에 두면 겹쳐 보인다. */
    const animLiveUpperY = useRef(new Animated.Value(0)).current;
    const animLiveFrameY = useRef(new Animated.Value(0)).current;
    const animLiveBlindY = useRef(new Animated.Value(0)).current;
    const animLiveUpperOpacity = useRef(new Animated.Value(0)).current;
    const animLiveFrameOpacity = useRef(new Animated.Value(0)).current;
    const animLiveBlindOpacity = useRef(new Animated.Value(0)).current;
    // 화살표가 지금 보이는 중인지(처음 나타날 때는 이동 애니메이션 없이 바로 그 자리에 띄운다)
    const liveArrowShown = useRef({ upper: false, lowerFrame: false, lowerBlind: false });
    const hasLive = liveUpperPosition !== undefined
        && liveLowerFramePosition !== undefined
        && liveLowerBlindPosition !== undefined;

    useEffect(() => {
        if (!layoutReady || liveUpperPosition === undefined
            || liveLowerFramePosition === undefined || liveLowerBlindPosition === undefined) return;
        const h = containerHeight.current;
        const innerY = h * FRAME_INSET.top;
        const innerH = h * (1 - FRAME_INSET.top - FRAME_INSET.bottom);
        const dz = innerH - BAR_HEIGHT;
        const lfRange = Math.max(0, dz - BAR_HEIGHT);
        if (dz <= 0) return;

        const top = innerY + BAR_HEIGHT; // 상단 블라인드가 시작하는 y
        const lfOffset = (liveLowerFramePosition / 100) * lfRange;
        const spBelow = Math.max(0, dz - lfOffset - BAR_HEIGHT);
        const targets = {
            upper: {
                y: top + Math.min((liveUpperPosition / 100) * lfRange, lfOffset),
                show: Math.abs(liveUpperPosition - upperPosition) > LIVE_ARROW_TOLERANCE,
                anim: animLiveUpperY, opacity: animLiveUpperOpacity,
            },
            lowerFrame: {
                y: top + lfOffset + BAR_HEIGHT / 2,
                show: Math.abs(liveLowerFramePosition - lowerFramePosition) > LIVE_ARROW_TOLERANCE,
                anim: animLiveFrameY, opacity: animLiveFrameOpacity,
            },
            lowerBlind: {
                y: top + lfOffset + BAR_HEIGHT + Math.min((liveLowerBlindPosition / 100) * lfRange, spBelow),
                show: Math.abs(liveLowerBlindPosition - lowerBlindPosition) > LIVE_ARROW_TOLERANCE,
                anim: animLiveBlindY, opacity: animLiveBlindOpacity,
            },
        };

        (Object.keys(targets) as Array<keyof typeof targets>).forEach((axis) => {
            const t = targets[axis];
            const wasShown = liveArrowShown.current[axis];
            if (t.show && !wasShown) {
                t.anim.setValue(t.y);
            } else {
                Animated.timing(t.anim, {
                    toValue: t.y, duration: LIVE_ARROW_MOVE_MS, easing: Easing.linear, useNativeDriver: false,
                }).start();
            }
            if (t.show !== wasShown) {
                Animated.timing(t.opacity, {
                    toValue: t.show ? 1 : 0, duration: LIVE_ARROW_FADE_MS, useNativeDriver: false,
                }).start();
                liveArrowShown.current[axis] = t.show;
            }
        });
    }, [liveUpperPosition, liveLowerFramePosition, liveLowerBlindPosition,
        upperPosition, lowerFramePosition, lowerBlindPosition, layoutReady]);

    const startValues = useRef({ upper: 0, lowerFrame: 0, lowerBlind: 0 });
    // 드래그 중 실시간으로 갱신되는 "아직 커밋 안 된" 값. 드래그 중에는 이
    // 값만 갱신하고 화면(syncAnims)만 업데이트하며, 부모의 onXxxChange(실제
    // BLE 신호 전송)는 절대 호출하지 않는다 — 손을 뗄 때(handleRelease)
    // startValues와 비교해 실제로 바뀐 축만 한 번씩 커밋한다. 예전에는
    // onPanResponderMove마다 매번 onXxxChange를 호출해서 드래그 한 번에
    // BLE 명령이 수십~수백 번 나갔다.
    const pendingValues = useRef({ upper: 0, lowerFrame: 0, lowerBlind: 0 });

    /* ── 공통 기하 계산 ── */
    const getGeom = () => {
        const inner = getInnerArea();
        const dragZone = Math.max(0, inner.height - BAR_HEIGHT);
        const lfRange = Math.max(0, dragZone - BAR_HEIGHT);
        return { dragZone, lfRange };
    };

    /**
     * 하단 프레임이 newFrame으로 움직일 때 하단 블라인드 raw값을 clamp.
     * ControlScreen.tsx의 clampLowerBlindForFrame과 완전히 동일한 원칙 —
     * lowerBlindPosition(raw)은 main.py/lower_body.py가 그대로 받아 모터
     * 자신의 절대 인코더 위치로 쓰는 값이라(프레임과 무관, lfRange 전체
     * 스케일 기준 절대값) 프레임이 움직여도 값 자체는 절대 재계산하지
     * 않는다. 단, 그 절대값이 새로 남은 공간(newSpaceBelow)보다 커서 바닥을
     * 뚫고 나가게 될 때만 정확히 그 공간만큼만 감아올린다 — 무조건 100(모터
     * 최대 전개)으로 고정하면 실제 필요한 것보다 훨씬 많이 감기고, 나중에
     * 프레임을 다시 올렸을 때 "100%"가 그때그때의 spaceBelow만큼 다시
     * 펼쳐지는 것처럼 보이는(=계속 자라나 보이는) 버그가 생긴다.
     */
    const clampLowerBlindForFrame = (lowerBlindPct: number, newFrame: number): number => {
        const newSpaceBelow = 100 - newFrame;
        if (newSpaceBelow <= 0) return 0;
        return lowerBlindPct <= newSpaceBelow ? lowerBlindPct : newSpaceBelow;
    };

    /**
     * 드래그 중 애니메이션 동기화. 세 요소를 "항상 함께" 각자의 최대 허용 픽셀로 clamp.
     * 하나라도 빠뜨리면 프레임이 움직일 때 블라인드가 창틀을 뚫고 나간다.
     * 하단 블라인드의 "자연 길이"는 고정 스케일(lfRange) 기준으로 계산하고, 렌더링
     * 시점에만 현재 남은 공간(spaceBelow)으로 clamp한다 — 그래야 값이 안 바뀌었는데도
     * 프레임 이동만으로 천이 시각적으로 커졌다 작아졌다 하는 현상이 없어진다.
     */
    const syncAnims = (upper: number, lowerFrame: number, lowerBlind: number) => {
        const { dragZone, lfRange } = getGeom();
        if (dragZone <= 0) return;
        const lfOffset = (lowerFrame / 100) * lfRange;
        const spaceBelow = Math.max(0, dragZone - lfOffset - BAR_HEIGHT);
        animLowerFrameOffset.setValue(lfOffset);
        animUpperBlindH.setValue(Math.max(0, Math.min((upper / 100) * lfRange, lfOffset)));
        animLowerBlindH.setValue(Math.max(0, Math.min((lowerBlind / 100) * lfRange, spaceBelow)));
    };

    // 지금 실제로 손가락이 잡고 있는 축 -- release 시점에 이 축은 값이 시작값과
    // 같아 보여도 무조건 재전송한다 (아래 flushPendingChanges 참고).
    const activeAxisRef = useRef<'upper' | 'lowerFrame' | 'lowerBlind' | null>(null);

    const handleGrantWithRefs = (axis: 'upper' | 'lowerFrame' | 'lowerBlind') => () => {
        isDragging.current = true;
        activeAxisRef.current = axis;
        if (onInteractionStart) onInteractionStart();

        startValues.current = {
            upper: latestUpperPos.current,
            lowerFrame: latestLowerFramePos.current,
            lowerBlind: latestLowerBlindPos.current,
        };
        pendingValues.current = { ...startValues.current };
    };

    /**
     * 손을 뗀 시점에 실제로 커밋(=BLE 신호 전송)한다.
     *
     * ⚠️ 지금 직접 조작한 축(activeAxisRef)은 값이 시작값과 같아 보여도
     * 무조건 다시 보낸다. XBee(무선) 구간은 확인 응답이 없어서 방금 보낸
     * 명령이 실제로 기기에 도달했는지 앱은 알 수 없다 -- 만약 유실됐다면
     * 실제 모터는 안 움직였는데 앱은 "이미 그 값이다"라고 믿고 있는 상태가
     * 되는데, 이때 diff가 0이라고 재전송을 건너뛰면 사용자가 같은 위치를
     * 몇 번을 다시 터치해도 영원히 신호가 안 나가는 버그가 생긴다(재시도
     * 수단이 완전히 막힘). 반면 충돌로 "부수적으로" 같이 바뀐 다른 축은
     * 실제로 값이 달라졌을 때만 보내는 diff 체크를 그대로 유지한다 --
     * 안 그러면 상관없는 축까지 매 드래그마다 불필요하게 재전송된다.
     */
    const flushPendingChanges = () => {
        const { upper, lowerFrame, lowerBlind } = pendingValues.current;
        const start = startValues.current;
        const axis = activeAxisRef.current;
        const sendUpper = axis === 'upper' || Math.abs(upper - start.upper) > 0.5;
        const sendFrame = axis === 'lowerFrame' || Math.abs(lowerFrame - start.lowerFrame) > 0.5;
        const sendBlind = axis === 'lowerBlind' || Math.abs(lowerBlind - start.lowerBlind) > 0.5;
        // 보내는 순서: 길을 비켜주는 축을 먼저 보낸다(숫자 패널/▲▼과 같은 규칙).
        // 파이는 상단이 프레임에 닿아 있을 때 프레임이 아직 안 움직이고 있으면 상단
        // 목표를 버린다(main.py _movement_allowed). 그래서 상단이 내려가며 프레임을
        // 밀 때는 프레임(과 하단)을 먼저, 프레임이 올라가며 상단을 밀어 올릴 때는
        // 상단을 먼저 보내야 둘이 같이 움직인다.
        if (upper > start.upper) {
            if (sendFrame) onLowerFrameChange(lowerFrame);
            if (sendBlind) onLowerBlindChange(lowerBlind);
            if (sendUpper) onUpperChange(upper);
        } else {
            if (sendUpper) onUpperChange(upper);
            if (sendFrame) onLowerFrameChange(lowerFrame);
            if (sendBlind) onLowerBlindChange(lowerBlind);
        }
        activeAxisRef.current = null;
    };

    const handleRelease = () => {
        isDragging.current = false;
        flushPendingChanges();
        if (onInteractionEnd) onInteractionEnd();
    };

    /* ═══ PanResponder: 상단 블라인드 ═══ */
    const upperResponder = useRef(
        PanResponder.create({
            onStartShouldSetPanResponder: () => true,
            onMoveShouldSetPanResponder: () => true,
            onPanResponderTerminationRequest: () => false,
            onPanResponderGrant: handleGrantWithRefs('upper'),
            onPanResponderMove: (_evt, gs) => {
                const inner = getInnerArea();
                // 드래그 가능 전체 높이 (상단 바 아래 ~ inner 바닥)
                const dragZone = inner.height - BAR_HEIGHT;
                if (dragZone <= 0) return;

                // 상단 블라인드는 하단 프레임과 같은 스케일(lfRange = dragZone - BAR_HEIGHT)을
                // 기준으로 삼아야 "닿음 = 100%"가 정확히 일치한다.
                const lfRange = dragZone - BAR_HEIGHT;
                if (lfRange <= 0) return;

                // 하단 프레임의 현재 Y offset (lfRange 내에서)
                const lowerFrameTopOffset = (startValues.current.lowerFrame / 100) * lfRange;

                // 상단 블라인드 최대 높이 = 하단 프레임 바 시작까지
                const maxUpperHeight = lowerFrameTopOffset;

                const dp = (gs.dy / lfRange) * 100;
                let newUpper = Math.max(0, Math.min(100, startValues.current.upper + dp));

                // 상단 블라인드 높이(px) — 하단 프레임과 동일한 lfRange 스케일
                const upperH = (newUpper / 100) * lfRange;

                // 충돌 처리: 상단 블라인드가 하단 프레임을 밀어냄
                let effectiveLF = startValues.current.lowerFrame;
                let effectiveLB = startValues.current.lowerBlind;
                if (upperH > maxUpperHeight) {
                    // 하단 프레임을 밀어내기
                    const newLFOffset = upperH;
                    const newLF = Math.min(100, (newLFOffset / lfRange) * 100);
                    effectiveLF = newLF;

                    // 하단 블라인드는 실제로 바닥에 닿아 더 이상 안 들어갈 때만 감아올린다
                    // (clamp-only — 프레임이 움직였다고 값 자체를 재계산하지 않는다)
                    effectiveLB = clampLowerBlindForFrame(startValues.current.lowerBlind, newLF);

                    // 상단 블라인드와 하단 프레임이 이제 같은 스케일(lfRange)이므로
                    // newUpper는 이미 0~100으로 클램프되어 있고, newLF가 100%에 도달하면
                    // upperH도 자연히 lfRange(=lfOffset의 최댓값)에서 멈춘다 — 별도 cap 불필요.
                }

                // 드래그 중에는 화면만 갱신하고 실제 신호(onXxxChange)는 보내지 않는다 —
                // 손을 뗄 때 flushPendingChanges가 한 번에 커밋한다.
                pendingValues.current = { upper: newUpper, lowerFrame: effectiveLF, lowerBlind: effectiveLB };
                syncAnims(newUpper, effectiveLF, effectiveLB);
            },
            onPanResponderRelease: handleRelease,
            onPanResponderTerminate: handleRelease,
        })
    ).current;

    /* ═══ PanResponder: 하단 프레임 ═══ */
    const lowerFrameResponder = useRef(
        PanResponder.create({
            onStartShouldSetPanResponder: () => true,
            onMoveShouldSetPanResponder: () => true,
            onPanResponderTerminationRequest: () => false,
            onPanResponderGrant: handleGrantWithRefs('lowerFrame'),
            onPanResponderMove: (_evt, gs) => {
                const inner = getInnerArea();
                const dragZone = inner.height - BAR_HEIGHT;
                // 하단 프레임이 이동할 수 있는 영역 = dragZone - BAR_HEIGHT (자기 자신 높이)
                const lowerFrameRange = dragZone - BAR_HEIGHT;
                if (lowerFrameRange <= 0) return;

                const dp = (gs.dy / lowerFrameRange) * 100;
                const newLF = Math.max(0, Math.min(100, startValues.current.lowerFrame + dp));

                // 하단 프레임 top offset (px)
                const lfTopOffset = (newLF / 100) * lowerFrameRange;

                // 상단 블라인드 높이 (px) — 하단 프레임과 동일한 lowerFrameRange 스케일
                // (드래그 중엔 상단 블라인드 값이 안 바뀌므로 드래그 시작 스냅샷을 기준으로 삼는다)
                const upperH = (startValues.current.upper / 100) * lowerFrameRange;

                // 충돌 처리 ①: 하단 프레임이 상단 블라인드 위로 올라가면 상단 블라인드를 줄임
                let effectiveUpper = startValues.current.upper;
                if (lfTopOffset < upperH) {
                    effectiveUpper = Math.max(0, (lfTopOffset / lowerFrameRange) * 100);
                }

                // 충돌 처리 ②: 하단 블라인드는 실제로 바닥에 닿아 더 이상 안 들어갈
                // 때만 감아올린다 (clamp-only — 프레임이 움직였다고 값 자체를 재계산하지 않는다)
                const effectiveLB = clampLowerBlindForFrame(startValues.current.lowerBlind, newLF);

                // 드래그 중에는 화면만 갱신하고 실제 신호(onXxxChange)는 보내지 않는다 —
                // 손을 뗄 때 flushPendingChanges가 한 번에 커밋한다.
                pendingValues.current = { upper: effectiveUpper, lowerFrame: newLF, lowerBlind: effectiveLB };
                syncAnims(effectiveUpper, newLF, effectiveLB);
            },
            onPanResponderRelease: handleRelease,
            onPanResponderTerminate: handleRelease,
        })
    ).current;

    /* ═══ PanResponder: 하단 블라인드 ═══ */
    const lowerBlindResponder = useRef(
        PanResponder.create({
            onStartShouldSetPanResponder: () => true,
            onMoveShouldSetPanResponder: () => true,
            onPanResponderTerminationRequest: () => false,
            onPanResponderGrant: handleGrantWithRefs('lowerBlind'),
            onPanResponderMove: (_evt, gs) => {
                const inner = getInnerArea();
                const dragZone = inner.height - BAR_HEIGHT;
                const lowerFrameRange = dragZone - BAR_HEIGHT;
                // 하단 프레임 아래 ~ inner 바닥 까지 = 남은 공간
                const lfTopOffset = (startValues.current.lowerFrame / 100) * lowerFrameRange;
                const spaceBelow = dragZone - lfTopOffset - BAR_HEIGHT;
                if (spaceBelow <= 0) return;

                const dp = (gs.dy / spaceBelow) * 100;
                // ⚠️ 0~100으로만 clamp하면, 손가락이 바닥에 닿는 지점을 지나
                // 더 내려가도 화면(렌더)은 이미 spaceBelow로 꽉 차서 안 변하는데
                // 값(raw %)은 100까지 계속 올라간다 -- 눈에는 안 보이지만 실제
                // 커밋되는 값이 손가락이 멈춘 정확한 위치에 따라 매번 달라지는
                // 버그였다. 화면이 실제로 꽉 차는(=바닥에 닿는) 지점 이상으로는
                // 값 자체가 더 늘지 않도록 프레임 기준 최대치(100-frame)로도
                // clamp한다 -- clampLowerBlindForFrame과 동일한 "이 공간에
                // 들어가는 최대값" 계산이다.
                const newLB = clampLowerBlindForFrame(
                    Math.max(0, Math.min(100, startValues.current.lowerBlind + dp)),
                    startValues.current.lowerFrame
                );

                // 드래그 중에는 화면만 갱신하고 실제 신호(onXxxChange)는 보내지 않는다 —
                // 손을 뗄 때 flushPendingChanges가 한 번에 커밋한다.
                pendingValues.current = { ...pendingValues.current, lowerBlind: newLB };
                syncAnims(startValues.current.upper, startValues.current.lowerFrame, newLB);
            },
            onPanResponderRelease: handleRelease,
            onPanResponderTerminate: handleRelease,
        })
    ).current;

    /* ═══ 레이아웃 계산 (렌더용) ═══ */
    const w = containerWidth.current;
    const h = containerHeight.current;
    const inner = {
        x: w * FRAME_INSET.left,
        y: h * FRAME_INSET.top,
        width: w * (1 - FRAME_INSET.left - FRAME_INSET.right),
        height: h * (1 - FRAME_INSET.top - FRAME_INSET.bottom),
    };

    // 드래그 가능 영역 (상단 바 아래 ~ inner 바닥)
    const dragZone = inner.height - BAR_HEIGHT;
    // 하단 프레임이 이동할 수 있는 범위 (상단 바 아래 ~ inner 바닥 - 하단 바 높이)
    const lowerFrameRange = Math.max(0, dragZone - BAR_HEIGHT);

    // 하단 프레임 top offset (dragZone 내에서, px) — 정적 계산 (스타일 직접 사용 안 함, Animated로 대체)
    const lowerFrameOffset = (lowerFramePosition / 100) * lowerFrameRange;

    // 하단 블라인드 남은 공간
    const spaceBelow = Math.max(0, dragZone - lowerFrameOffset - BAR_HEIGHT);

    /* ═══ 절대 좌표 (컨테이너 기준) ═══ */
    const topBarY = inner.y;
    const topBarLeft = inner.x;
    const topBarWidth = inner.width;
    const upperBlindTop = topBarY + BAR_HEIGHT;

    return (
        <View style={s.outerContainer}>
            <ImageBackground
                source={require('../../assets/frame.png')}
                style={[s.thickOuterFrame, { backgroundColor: 'transparent', elevation: 0, shadowOpacity: 0 }]}
                imageStyle={{ borderRadius: 36, resizeMode: 'stretch' }}
            >
                <View style={s.innerMaskContainer} onLayout={handleLayout}>

                    {layoutReady && (
                        <>
                            {/* ━━ 상단 프레임 바 (고정, inner 최상단) ━━ */}
                            <View
                                style={[s.caseBar, {
                                    top: topBarY,
                                    left: topBarLeft,
                                    width: topBarWidth,
                                    backgroundColor: 'transparent',
                                    elevation: 0,
                                    shadowOpacity: 0,
                                }]}
                            >
                                <Image
                                    source={require('../../assets/top body.png')}
                                    style={[StyleSheet.absoluteFill, { width: '100%', height: '100%' }]}
                                    resizeMode="stretch"
                                />
                                <Text style={s.caseBarText}>상단 프레임</Text>
                            </View>

                            {/* ━━ 상단 블라인드 천 (Animated) — 항상 최소 32px 터치 영역 유지 ━━ */}
                            <Animated.View
                                style={[s.fabricSurface, {
                                    top: upperBlindTop,
                                    left: topBarLeft,
                                    width: topBarWidth,
                                    height: upperBlindHeight,                          // 왜곡 없이 실제 값 그대로
                                    minHeight: lowerFrameOffset >= 32 ? 32 : 0,        // 최소 터치 영역은 minHeight로 분리
                                    backgroundColor: 'transparent',
                                    overflow: 'hidden',
                                }]}
                                {...upperResponder.panHandlers}
                            >
                                {/* 시각적인 블라인드 천: 표시 여부를 정적(prop 기반) 높이 값으로
                                    게이팅하지 않는다 -- 이제 드래그 중에는 onXxxChange(=prop)가 release
                                    시점에만 갱신되므로, 드래그 도중엔 이 정적 값이 드래그 시작 시점에
                                    멈춰 있다. 0에서 시작하는 드래그였다면 이 조건이 계속 false로 굳어서
                                    실제 천(색상)은 하나도 안 그려지고 컨테이너의 안드로이드 전용
                                    elevation 그림자만 움직이는 것처럼 보이는 버그가 있었다. height를
                                    실시간 Animated 값(animUpperBlindH)에 맡기고 항상 렌더링한다. */}
                                <Animated.View
                                    style={[StyleSheet.absoluteFill, {
                                        backgroundColor: '#E2E8F0',
                                        height: upperBlindHeight,
                                    }]}
                                    pointerEvents="none"
                                >
                                    <LinearGradient
                                        colors={['rgba(255,255,255,0.8)', 'rgba(255,255,255,0)']}
                                        start={{ x: 0, y: 0 }}
                                        end={{ x: 0, y: 1 }}
                                        style={StyleSheet.absoluteFill}
                                    />
                                    <View style={s.fabricBottomLip} />
                                </Animated.View>
                            </Animated.View>

                            {/* ━━ 하단 프레임 바 (Animated 이동) ━━ */}
                            <Animated.View
                                style={[s.caseBar, {
                                    top: animLowerFrameOffset.interpolate({
                                        inputRange: [0, 9999],
                                        outputRange: [upperBlindTop, upperBlindTop + 9999],
                                        extrapolate: 'clamp',
                                    }),
                                    left: topBarLeft,
                                    width: topBarWidth,
                                    backgroundColor: 'transparent',
                                    elevation: 0,
                                    shadowOpacity: 0,
                                }]}
                                {...lowerFrameResponder.panHandlers}
                            >
                                <Image
                                    source={require('../../assets/bottom body.png')}
                                    style={[StyleSheet.absoluteFill, { width: '100%', height: '100%' }]}
                                    resizeMode="stretch"
                                />
                                <Text style={s.caseBarText}>하단 프레임</Text>
                            </Animated.View>

                            {/* ━━ 하단 블라인드 천 (Animated) — spaceBelow 다 콜 때만 렌더링 ━━ */}
                            {spaceBelow > 2 && (
                            <Animated.View
                                style={[s.fabricSurface, {
                                    top: animLowerFrameOffset.interpolate({
                                        inputRange: [0, 9999],
                                        outputRange: [upperBlindTop + BAR_HEIGHT, upperBlindTop + BAR_HEIGHT + 9999],
                                        extrapolate: 'clamp',
                                    }),
                                    left: topBarLeft,
                                    width: topBarWidth,
                                    // 최소값 = Math.min(32, spaceBelow), 최대값 = spaceBelow (프레임 침범 방지)
                                    height: lowerBlindHeight,                // 왜곡 없이 실제 값 그대로
                                    minHeight: Math.min(32, spaceBelow),    // 최소 크기는 minHeight로 분리
                                    backgroundColor: 'transparent',
                                    overflow: 'hidden',
                                }]}
                                {...lowerBlindResponder.panHandlers}
                            >
                                {/* 시각적인 블라인드 천: 정적(prop 기반) 높이 값으로 게이팅하지
                                    않는다 -- 드래그 중엔 이 값이 드래그 시작 시점에 멈춰 있어서, 0에서
                                    시작한 드래그는 실제 천이 하나도 안 그려지고 안드로이드 전용
                                    elevation 그림자만 보이는 버그가 있었다. height를 실시간 Animated
                                    값(animLowerBlindH)에 맡기고 항상 렌더링한다. */}
                                <Animated.View
                                    style={[StyleSheet.absoluteFill, {
                                        backgroundColor: '#BAE6FD',
                                        height: lowerBlindHeight,
                                    }]}
                                    pointerEvents="none"
                                >
                                    <LinearGradient
                                        colors={['rgba(255,255,255,0.6)', 'rgba(255,255,255,0)']}
                                        start={{ x: 0, y: 0 }}
                                        end={{ x: 0, y: 1 }}
                                        style={StyleSheet.absoluteFill}
                                    />
                                    <View style={[s.fabricBottomLip, { backgroundColor: '#7DD3FC' }]} />
                                </Animated.View>
                            </Animated.View>
                            )}

                            {/* ━━ 실제 위치 화살표 (목표와 다른 축만, 터치 안 받음) ━━ */}
                            {hasLive && (
                                <>
                                    <Animated.View
                                        pointerEvents="none"
                                        style={[s.liveArrow, {
                                            left: inner.x + inner.width + 1,
                                            top: Animated.subtract(animLiveUpperY, LIVE_ARROW_BOX_H / 2),
                                            opacity: animLiveUpperOpacity,
                                        }]}
                                    >
                                        <LiveArrow direction="left" color={ARROW_COLORS.upper} />
                                    </Animated.View>
                                    <Animated.View
                                        pointerEvents="none"
                                        style={[s.liveArrow, {
                                            left: inner.x - LIVE_ARROW_BOX_W - 1,
                                            top: Animated.subtract(animLiveFrameY, LIVE_ARROW_BOX_H / 2),
                                            opacity: animLiveFrameOpacity,
                                        }]}
                                    >
                                        <LiveArrow direction="right" color={ARROW_COLORS.lowerFrame} />
                                    </Animated.View>
                                    <Animated.View
                                        pointerEvents="none"
                                        style={[s.liveArrow, {
                                            left: inner.x + inner.width + 1,
                                            top: Animated.subtract(animLiveBlindY, LIVE_ARROW_BOX_H / 2),
                                            opacity: animLiveBlindOpacity,
                                        }]}
                                    >
                                        <LiveArrow direction="left" color={ARROW_COLORS.lowerBlind} />
                                    </Animated.View>
                                </>
                            )}
                        </>
                    )}

                    {/* Inner Shadow 오버레이 */}
                    <View style={s.innerShadowOverlay} pointerEvents="none" />
                </View>
            </ImageBackground>
        </View>
    );
}

/* ═══════════════════════════════════════════
   스타일시트
   ═══════════════════════════════════════════ */
const s = StyleSheet.create({
    outerContainer: {
        marginBottom: spacing.lg,
        alignItems: 'stretch',
        paddingHorizontal: 16,
    },

    thickOuterFrame: {
        width: '100%',
        aspectRatio: 0.82,
        backgroundColor: '#9CA3AF',
        borderRadius: 36,
        overflow: 'hidden',
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 15 },
        shadowOpacity: 0.2,
        shadowRadius: 25,
        elevation: 15,
    },

    innerMaskContainer: {
        flex: 1,
        backgroundColor: 'transparent',
        borderRadius: 0,
        overflow: 'hidden',
        position: 'relative',
    },

    innerShadowOverlay: {
        ...StyleSheet.absoluteFillObject,
        borderWidth: 6,
        borderColor: 'rgba(0,0,0,0.08)',
        borderRadius: 16,
    },

    /* ── 프레임 바 (상단/하단 공통) ── */
    caseBar: {
        position: 'absolute',
        height: BAR_HEIGHT,
        justifyContent: 'center',
        alignItems: 'center',
        zIndex: 30,
        borderRadius: 6,
        overflow: 'hidden',
    },
    caseBarText: {
        color: '#FFFFFF',
        fontSize: 10,
        fontWeight: '700',
        opacity: 0.8,
    },

    /* ── 블라인드 천 (공통) ── */
    fabricSurface: {
        position: 'absolute',
        zIndex: 10,
        overflow: 'hidden',
        borderBottomLeftRadius: 6,
        borderBottomRightRadius: 6,
    },

    /* ── 실제 위치 화살표 (창틀 위, 블라인드/프레임 바보다 위) ── */
    liveArrow: {
        position: 'absolute',
        zIndex: 40,
        elevation: 0,
    },

    /* ── 천 밑단 ── */
    fabricBottomLip: {
        position: 'absolute',
        bottom: 0,
        left: 0,
        right: 0,
        height: 5,
        backgroundColor: '#CBD5E1',
        borderTopWidth: 1,
        borderTopColor: 'rgba(255,255,255,0.5)',
    },
});
