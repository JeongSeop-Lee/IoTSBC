import React, { useState } from 'react';
import { View, StyleSheet, Text, Image, ImageBackground, LayoutChangeEvent } from 'react-native';
import { spacing } from '../styles/theme';
import { LinearGradient } from 'expo-linear-gradient';

interface VisualBlindPreviewProps {
    upperPosition: number;
    lowerFramePosition: number;
    lowerBlindPosition: number;
}

/* ═══════════════════════════════════════════
   제어 화면(VisualBlindControl)과 동일한 시각 스타일을
   그대로 축소해서 보여주는 정적(non-interactive) 미리보기.
   frame.png / top body.png / bottom body.png 를 그대로 사용하고,
   드래그(PanResponder)만 제거한 버전.
   ═══════════════════════════════════════════ */

/* frame.png 내부 창 영역 인셋 비율 — 제어 화면과 동일한 값 사용 */
const FRAME_INSET = {
    top: 0.06,
    bottom: 0.06,
    left: 0.06,
    right: 0.06,
};

const BAR_HEIGHT = 22; // 제어 화면(36px) 대비 축소된 프레임 바 두께

/** 정중앙에 뜨는 화이트 알약 배지 (제어 화면과 동일 스타일, 축소) */
const FloatingBadge = ({ value }: { value: number }) => (
    <View style={badgeStyles.container} pointerEvents="none">
        <Text style={badgeStyles.text}>{Math.round(value)}%</Text>
    </View>
);

const badgeStyles = StyleSheet.create({
    container: {
        position: 'absolute',
        alignSelf: 'center',
        top: '50%',
        marginTop: -9,
        backgroundColor: '#FFFFFF',
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 10,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.1,
        shadowRadius: 3,
        elevation: 2,
        zIndex: 50,
    },
    text: {
        fontSize: 9,
        fontWeight: '700',
        color: '#475569',
        letterSpacing: 0.2,
    },
});

/* ═══════════════════════════════════════════
   미리보기 메인 컴포넌트
   ═══════════════════════════════════════════ */
export default function VisualBlindPreview({
    upperPosition,
    lowerFramePosition,
    lowerBlindPosition,
}: VisualBlindPreviewProps) {
    const [size, setSize] = useState({ width: 0, height: 0 });

    const handleLayout = (e: LayoutChangeEvent) => {
        const { width, height } = e.nativeEvent.layout;
        if (Math.abs(width - size.width) > 0.5 || Math.abs(height - size.height) > 0.5) {
            setSize({ width, height });
        }
    };

    const { width: w, height: h } = size;
    const ready = w > 0 && h > 0;

    /* ── 내부 창 영역(inner window area) 계산 — 제어 화면과 동일 로직 ── */
    const inner = {
        x: w * FRAME_INSET.left,
        y: h * FRAME_INSET.top,
        width: w * (1 - FRAME_INSET.left - FRAME_INSET.right),
        height: h * (1 - FRAME_INSET.top - FRAME_INSET.bottom),
    };

    const dragZone = Math.max(0, inner.height - BAR_HEIGHT);
    const lowerFrameRange = Math.max(0, dragZone - BAR_HEIGHT);
    const lowerFrameOffset = (lowerFramePosition / 100) * lowerFrameRange;

    // 제어 화면(VisualBlindControl)과 같은 스케일: 상단 블라인드도 프레임 이동 구간(lowerFrameRange) 기준
    const upperBlindH = Math.max(0, Math.min((upperPosition / 100) * lowerFrameRange, lowerFrameOffset));

    /* 표시용 "상단 블라인드 %"는 제어 화면(ControlScreen)과 같은 기준으로 맞춘다.
       upperPosition prop 자체는 raw(전체 구간 기준) 값이라 그대로 보여주면
       제어 화면에 입력한 숫자와 다르게 보인다(예: 제어에서 25 입력 → 여기선
       raw값인 13%로 뜸). 제어 화면과 동일하게 "하단 프레임 기준 상대%"로
       환산해서 보여줘야 두 화면 숫자가 일치한다. */
    const upperDisplayPct = lowerFramePosition > 0
        ? Math.min(100, Math.round((upperPosition / lowerFramePosition) * 100))
        : 0;

    const spaceBelow = Math.max(0, dragZone - lowerFrameOffset - BAR_HEIGHT);
    // 하단 블라인드 그림도 제어 화면과 같은 고정 스케일(lowerFrameRange)로 그리고 남은 공간에서만 자른다.
    // 예전처럼 남은 공간(spaceBelow)에 비례해 그리면 프레임 위치에 따라 같은 길이가 다르게 보였다.
    const lowerBlindH = Math.max(0, Math.min((lowerBlindPosition / 100) * lowerFrameRange, spaceBelow));

    /* 표시용 "하단 블라인드 %"도 제어 화면(ControlScreen)과 같은 기준인
       "하단 프레임 아래 남은 공간 대비 상대%"로 환산한다. lowerBlindPosition은 raw
       (창 전체 기준) 값이라 그대로 보여주면 예를 들어 프레임 50%에서 남은 공간을
       다 채웠을 때 제어 화면은 100%, 홈은 50%로 서로 다르게 보였다. */
    const lowerBlindSpaceBelow = 100 - lowerFramePosition;
    const lowerBlindDisplayPct = lowerBlindSpaceBelow > 0
        ? Math.min(100, Math.round((lowerBlindPosition / lowerBlindSpaceBelow) * 100))
        : 0;

    const topBarY = inner.y;
    const topBarLeft = inner.x;
    const topBarWidth = inner.width;
    const upperBlindTop = topBarY + BAR_HEIGHT;

    return (
        <View style={s.outerContainer}>
            {/* 상태 텍스트 요약 (Preview 상단) */}
            <View style={ps.statusRow}>
                <View style={ps.statusBadge}>
                    <View style={[ps.dot, { backgroundColor: '#78909C' }]} />
                    <Text style={ps.statusLabel}>상단 블라인드 {upperDisplayPct}%</Text>
                </View>
                <View style={ps.statusBadge}>
                    <View style={[ps.dot, { backgroundColor: '#33507A' }]} />
                    <Text style={ps.statusLabel}>하단 프레임 {Math.round(lowerFramePosition)}%</Text>
                </View>
                <View style={ps.statusBadge}>
                    <View style={[ps.dot, { backgroundColor: '#3B82F6' }]} />
                    <Text style={ps.statusLabel}>하단 블라인드 {lowerBlindDisplayPct}%</Text>
                </View>
            </View>

            {/* ████ 제어 화면과 동일한 frame.png 기반 프레임 (축소판) ████ */}
            <ImageBackground
                source={require('../../assets/frame.png')}
                style={s.thickOuterFrame}
                imageStyle={{ borderRadius: 22, resizeMode: 'stretch' }}
                onLayout={handleLayout}
            >
                <View style={s.innerMaskContainer}>
                    {ready && (
                        <>
                            {/* ━━ 상단 프레임 바 ━━ */}
                            <View style={[s.caseBar, { top: topBarY, left: topBarLeft, width: topBarWidth }]}>
                                <Image
                                    source={require('../../assets/top body.png')}
                                    style={StyleSheet.absoluteFill}
                                    resizeMode="stretch"
                                />
                                <Text style={s.caseBarText}>상단 프레임</Text>
                            </View>

                            {/* ━━ 상단 블라인드 천 ━━ */}
                            <View
                                style={[
                                    s.fabricSurface,
                                    { top: upperBlindTop, left: topBarLeft, width: topBarWidth, height: upperBlindH, backgroundColor: '#E2E8F0' },
                                ]}
                            >
                                <LinearGradient
                                    colors={['rgba(255,255,255,0.8)', 'rgba(255,255,255,0)']}
                                    start={{ x: 0, y: 0 }}
                                    end={{ x: 0, y: 1 }}
                                    style={StyleSheet.absoluteFill}
                                />
                                <View style={s.fabricBottomLip} />
                                {upperBlindH > 22 && <FloatingBadge value={upperDisplayPct} />}
                            </View>

                            {/* ━━ 하단 프레임 바 ━━ */}
                            <View
                                style={[
                                    s.caseBar,
                                    { top: upperBlindTop + lowerFrameOffset, left: topBarLeft, width: topBarWidth },
                                ]}
                            >
                                <Image
                                    source={require('../../assets/bottom body.png')}
                                    style={StyleSheet.absoluteFill}
                                    resizeMode="stretch"
                                />
                                <Text style={s.caseBarText}>하단 프레임</Text>
                            </View>

                            {/* ━━ 하단 블라인드 천 ━━ */}
                            {spaceBelow > 2 && (
                                <View
                                    style={[
                                        s.fabricSurface,
                                        {
                                            top: upperBlindTop + lowerFrameOffset + BAR_HEIGHT,
                                            left: topBarLeft,
                                            width: topBarWidth,
                                            height: lowerBlindH,
                                            backgroundColor: '#BAE6FD',
                                        },
                                    ]}
                                >
                                    <LinearGradient
                                        colors={['rgba(255,255,255,0.6)', 'rgba(255,255,255,0)']}
                                        start={{ x: 0, y: 0 }}
                                        end={{ x: 0, y: 1 }}
                                        style={StyleSheet.absoluteFill}
                                    />
                                    <View style={[s.fabricBottomLip, { backgroundColor: '#7DD3FC' }]} />
                                    {lowerBlindH > 22 && <FloatingBadge value={lowerBlindDisplayPct} />}
                                </View>
                            )}
                        </>
                    )}

                    {/* 최상위에 덮이는 창틀 테두리 그림자 (Inner Shadow 흉내) */}
                    <View style={s.innerShadowOverlay} pointerEvents="none" />
                </View>
            </ImageBackground>
        </View>
    );
}

const ps = StyleSheet.create({
    statusRow: {
        flexDirection: 'row', justifyContent: 'space-around', width: '100%', marginBottom: spacing.md,
    },
    statusBadge: { flexDirection: 'row', alignItems: 'center', gap: 4 },
    dot: { width: 7, height: 7, borderRadius: 3.5 },
    statusLabel: { fontSize: 10, fontWeight: '600', color: '#64748B' },
});

/* ═══════════════════════════════════════════
   스타일시트 (제어 화면 스타일을 축소한 버전)
   ═══════════════════════════════════════════ */
const s = StyleSheet.create({
    outerContainer: {
        alignItems: 'center',
        marginTop: spacing.sm,
    },

    /* 카드 안의 네모칸을 꽉 채우되, frame.png가 찌그러지지 않도록
       제어 화면과 동일한 aspectRatio(0.82)는 유지한다. */
    thickOuterFrame: {
        width: '100%',
        aspectRatio: 0.82,
        backgroundColor: 'transparent',
        borderRadius: 22,
        overflow: 'hidden',
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 8 },
        shadowOpacity: 0.15,
        shadowRadius: 12,
        elevation: 8,
    },

    innerMaskContainer: {
        flex: 1,
        backgroundColor: 'transparent',
        overflow: 'hidden',
        position: 'relative',
    },

    innerShadowOverlay: {
        ...StyleSheet.absoluteFillObject,
        borderWidth: 4,
        borderColor: 'rgba(0,0,0,0.06)',
        borderRadius: 12,
    },

    caseBar: {
        position: 'absolute',
        height: BAR_HEIGHT,
        justifyContent: 'center',
        alignItems: 'center',
        zIndex: 30,
        borderRadius: 5,
        overflow: 'hidden',
    },
    caseBarText: {
        color: '#FFFFFF',
        fontSize: 7,
        fontWeight: '700',
        opacity: 0.85,
    },

    fabricSurface: {
        position: 'absolute',
        zIndex: 10,
        overflow: 'hidden',
        borderBottomLeftRadius: 4,
        borderBottomRightRadius: 4,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 3 },
        shadowOpacity: 0.1,
        shadowRadius: 4,
        elevation: 3,
    },

    fabricBottomLip: {
        position: 'absolute',
        bottom: 0,
        left: 0,
        right: 0,
        height: 3,
        backgroundColor: '#CBD5E1',
        borderTopWidth: 1,
        borderTopColor: 'rgba(255,255,255,0.4)',
    },
});
