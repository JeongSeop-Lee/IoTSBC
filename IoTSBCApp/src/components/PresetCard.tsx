import React, { useMemo, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, LayoutChangeEvent } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { Preset } from '../types';
import { spacing, borderRadius, typography, ThemeColors } from '../styles/theme';
import { useThemeColors } from '../hooks/useTheme';

interface PresetCardProps {
    preset: Preset;
    onPress: () => void;
}

/* ═══════════════════════════════════════════
   라벨과 값(예: "100%")을 한 줄에 나란히 두고, 값 칸은 "라벨:값 = 7:3"
   비율로 계산한다. 고정 px 최소폭을 두지 않고 순수 비율로만 계산해서
   카드 폭(휴대폰/화면 크기)에 따라 유동적으로 늘고 준다 -- 값이 너무
   좁아지는 경우의 안전장치는 아래 adjustsFontSizeToFit에 맡긴다.

   값(%)은 항상 "100%"를 기준으로 폰트 크기를 정한다 -- 0%/50%/100%가
   전부 같은 크기로 보여야 하는데, 각자 adjustsFontSizeToFit에 맡기면
   글자 수가 적은 값(0%, 50%)은 안 줄어들고 "100%"만 줄어들어서 값마다
   크기가 달라 보인다. 그래서 라벨 칸 기준 크기와 "100%" 기준 크기 중
   더 작은 쪽 하나로 통일해서 라벨/값 전부에 동일하게 적용한다.

   안드로이드(Roboto)와 iOS(San Francisco)는 같은 글자라도 실제 렌더 폭이
   달라서, 예전처럼 "글자수 × 가정한 배율"로 폰트 크기를 정하면 두 플랫폼의
   체감 크기가 달라진다(안드로이드가 더 작게 보이던 원래 버그). 그래서 글자수
   대신 실측값을 쓴다: 화면 밖(opacity:0)에 라벨 중 가장 긴 문자열을 실제로
   렌더해서 그 폭을 재고, 라벨 칸의 가용 폭과 비교해 폰트 크기를 계산한다 --
   플랫폼마다 자기 폰트로 직접 측정하므로 두 플랫폼에서 같은 비율로
   맞춰지고 격차가 사라진다.

   행마다 글자 수가 달라서 adjustsFontSizeToFit을 각자 따로 적용하면
   짧은 라벨만 덜 줄어들어 행마다 크기가 달라 보이는 문제가 있었다.
   → 카드 하나당 실제 렌더 폭을 한 번만 재서, "가장 긴 라벨 기준"으로
   폰트 크기를 하나만 계산하고 전부에 동일하게 적용한다.

   아이콘+이름(topSection)도 마찬가지로 실제 측정한 높이에 맞춰 아이콘
   크기/이름 폰트를 계산한다 -- 고정 56px 아이콘을 그대로 두면, 3열 배치
   카드에서 topSection에 할당된 실제 높이보다 아이콘이 커서 카드 밖으로
   튀어나오는 현상이 있었다.

   [들쭉날쭉 버그 근본 원인] Text에 adjustsFontSizeToFit + numberOfLines={1}을
   건 상태에서 width를 직접 줘도, 안드로이드에서는 그 width가 항상 지켜지지
   않고 실제 글자 내용 기준으로 다시 줄어드는 경우가 있었다(라벨 글자 수가
   행마다 달라서 값(%) 시작 위치가 행마다 들쭉날쭉했던 원인). 그래서 폭을
   강제하는 역할은 별도의 View(label/value 각각을 감싸는 고정폭 컨테이너)에
   맡기고, adjustsFontSizeToFit이 걸린 Text는 그 View 안에서 폰트 크기만
   줄이도록 분리했다 -- View는 안드로이드에서도 확실하게 width를 지킨다. */
const LABEL_COL_RATIO = 7;       // 라벨 칸 : 값 칸 = 7 : 3
const VALUE_COL_RATIO = 3;
const LONGEST_LABEL_TEXT = '상단 블라인드'; // 라벨 중 가장 김
const LONGEST_VALUE_TEXT = '100%';         // 값 중 가장 김 (0~100% 범위이므로 항상 최대)
const ITEM_FONT_MIN = 9;
const ITEM_FONT_MAX = 18;
const ICON_MIN = 24;
const ICON_MAX = 56;
const NAME_FONT_MIN = 10;
const NAME_FONT_MAX = typography.body.fontSize;

export default function PresetCard({
    preset,
    onPress,
}: PresetCardProps) {
    const colors = useThemeColors();
    const styles = useMemo(() => createStyles(colors), [colors]);
    const iconName = preset.icon || 'blinds';

    const [rowWidth, setRowWidth] = useState(0);
    const handleBottomLayout = (e: LayoutChangeEvent) => {
        const w = e.nativeEvent.layout.width;
        if (Math.abs(w - rowWidth) > 0.5) setRowWidth(w);
    };

    // 라벨/값 중 가장 긴 문자열이 ITEM_FONT_MAX 크기일 때 실제로 렌더되는 폭을
    // 화면 밖(opacity:0)에서 측정한다.
    const [labelRefWidth, setLabelRefWidth] = useState(0);
    const [valueRefWidth, setValueRefWidth] = useState(0);

    // bottomSection 자신의 좌우 padding(spacing.xs * 2)만큼은 실제 글자가
    // 들어갈 공간이 아니므로 먼저 빼야 한다 (안 빼면 그만큼 폭을 과대평가해서
    // 계산된 폰트가 너무 커지고, 그 결과로 글자가 잘린다).
    const contentWidth = Math.max(0, rowWidth - spacing.xs * 2);
    // 값 칸은 순수 7:3 비율로만 계산한다(고정 최소폭 없음 -- 카드 폭에 따라 유동적).
    const valueColWidth = contentWidth * (VALUE_COL_RATIO / (LABEL_COL_RATIO + VALUE_COL_RATIO));
    const labelColWidth = Math.max(0, contentWidth - valueColWidth);
    const itemFontSize = (rowWidth > 0 && labelRefWidth > 0 && valueRefWidth > 0)
        ? Math.min(
            ITEM_FONT_MAX,
            Math.max(
                ITEM_FONT_MIN,
                Math.min(
                    (labelColWidth / labelRefWidth) * ITEM_FONT_MAX,
                    (valueColWidth / valueRefWidth) * ITEM_FONT_MAX,
                )
            )
        )
        : ITEM_FONT_MAX;

    // topSection(아이콘+이름)의 실제 렌더 높이를 재서, 그 안에 확실히
    // 들어가도록 아이콘 크기/이름 폰트를 비율로 계산한다.
    const [topHeight, setTopHeight] = useState(0);
    const handleTopLayout = (e: LayoutChangeEvent) => {
        const h = e.nativeEvent.layout.height;
        if (Math.abs(h - topHeight) > 0.5) setTopHeight(h);
    };
    const iconSize = topHeight > 0
        ? Math.max(ICON_MIN, Math.min(ICON_MAX, topHeight * 0.5))
        : ICON_MAX;
    const nameFontSize = topHeight > 0
        ? Math.max(NAME_FONT_MIN, Math.min(NAME_FONT_MAX, topHeight * 0.2))
        : NAME_FONT_MAX;
    const topSpacing = Math.max(2, Math.min(spacing.sm, topHeight * 0.05));

    return (
        <TouchableOpacity
            style={[styles.container, styles.medium]}
            onPress={onPress}
            activeOpacity={0.7}
        >
            <View style={styles.topSection} onLayout={handleTopLayout}>
                <View
                    style={[
                        styles.iconContainer,
                        { width: iconSize, height: iconSize, borderRadius: iconSize / 2, marginBottom: topSpacing },
                    ]}
                >
                    <MaterialCommunityIcons
                        name={iconName as any}
                        size={Math.round(iconSize * 0.5)}
                        color="#6366F1"
                    />
                </View>
                <Text
                    style={[styles.name, { fontSize: nameFontSize, marginBottom: topSpacing }]}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.75}
                >
                    {preset.name}
                </Text>
            </View>

            <View style={styles.bottomSection} onLayout={handleBottomLayout}>
                {/* 화면에 안 보이게(opacity:0, absolute) 렌더해서 실제 렌더 폭만 잰다.
                    width 고정 스타일은 안 씌운다 -- 그러면 자연스러운(제약 없는)
                    폭을 잴 수 없다. */}
                <Text
                    style={{ position: 'absolute', opacity: 0, fontSize: ITEM_FONT_MAX, fontWeight: '600' }}
                    onLayout={(e) => setLabelRefWidth(e.nativeEvent.layout.width)}
                >
                    {LONGEST_LABEL_TEXT}
                </Text>
                <Text
                    style={{ position: 'absolute', opacity: 0, fontSize: ITEM_FONT_MAX, fontWeight: '600' }}
                    onLayout={(e) => setValueRefWidth(e.nativeEvent.layout.width)}
                >
                    {LONGEST_VALUE_TEXT}
                </Text>

                {/* preset.upperPosition은 raw(하단 프레임 기준과 무관한 절대값)로
                    저장돼 있다. 다른 화면(제어/홈 미리보기)은 전부 "하단 프레임 기준
                    상대%"로 보여주므로, 여기서 raw를 그대로 보여주면 프리셋을 실제로
                    적용했을 때 뜨는 값과 카드에 적힌 값이 달라 보인다. */}
                <PositionIndicator
                    label="상단 블라인드"
                    value={
                        preset.lowerFramePosition > 0
                            ? Math.min(100, Math.round((preset.upperPosition / preset.lowerFramePosition) * 100))
                            : 0
                    }
                    color="#6366F1"
                    fontSize={itemFontSize}
                    labelWidth={labelColWidth}
                    valueWidth={valueColWidth}
                />
                <PositionIndicator label="하단 프레임ㅤ" value={preset.lowerFramePosition} color="#8B5CF6" fontSize={itemFontSize} labelWidth={labelColWidth} valueWidth={valueColWidth} />
                {/* 하단 블라인드도 제어/홈 화면과 같은 "하단 프레임 아래 남은 공간 기준
                    상대%"로 보여준다. raw는 창 전체 기준이라, 프레임이 내려가 있으면 남은
                    공간을 다 채워도 100보다 작게 보인다. */}
                <PositionIndicator
                    label="하단 블라인드"
                    value={
                        100 - preset.lowerFramePosition > 0
                            ? Math.min(100, Math.round((preset.lowerBlindPosition / (100 - preset.lowerFramePosition)) * 100))
                            : 0
                    }
                    color="#A78BFA"
                    fontSize={itemFontSize}
                    labelWidth={labelColWidth}
                    valueWidth={valueColWidth}
                />
            </View>
        </TouchableOpacity>
    );
}

// 위치 인디케이터 컴포넌트
interface PositionIndicatorProps {
    label: string;
    value: number;
    color: string;
    fontSize: number;
    labelWidth: number;
    valueWidth: number;
}

function PositionIndicator({ label, value, color, fontSize, labelWidth, valueWidth }: PositionIndicatorProps) {
    const colors = useThemeColors();
    const styles = useMemo(() => createStyles(colors), [colors]);

    return (
        // width는 Text가 아니라 이 View들이 강제한다(안드로이드에서
        // adjustsFontSizeToFit + width 조합이 안 지켜지는 문제 회피).
        // View는 폭을 확실히 지키고, 안의 Text는 그 폭 안에서 폰트
        // 크기만 조절한다.
        <View style={styles.positionItem}>
            <View style={{ width: labelWidth }}>
                <Text
                    style={[styles.positionLabel, { fontSize }]}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.75}
                    allowFontScaling={false}
                >
                    {label}
                </Text>
            </View>
            <View style={{ width: valueWidth }}>
                <Text
                    style={[styles.positionValue, { color, fontSize }]}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.75}
                    allowFontScaling={false}
                >
                    {value}%
                </Text>
            </View>
        </View>
    );
}

function createStyles(colors: ThemeColors) {
    return StyleSheet.create({
        container: {
            backgroundColor: colors.surface,
            borderRadius: borderRadius.lg,
            aspectRatio: 0.7,           // 추가: 높이를 폭에 비례해서 자동 결정
            shadowColor: '#000',
            shadowOffset: { width: 0, height: 2 },
            shadowOpacity: 0.05,
            shadowRadius: 4,
            elevation: 2,
        },
        topSection: {                    // 새로 추가
            flex: 5,                     // 아이콘+이름 : 부품/퍼센트 비율 5:5
            alignItems: 'center',
            justifyContent: 'center',
        },
        medium: {
            paddingTop: spacing.md / 2,  // 기존(spacing.md=16) 대비 절반
            paddingBottom: spacing.xs / 2, // 기존(spacing.xs=4) 대비 절반
            paddingHorizontal: spacing.sm,
        },
        iconContainer: {
            width: 56,
            height: 56,
            borderRadius: 28,
            backgroundColor: colors.tintPrimaryBg,
            justifyContent: 'center',
            alignItems: 'center',
            marginBottom: spacing.sm,
        },
        name: {
            fontSize: typography.body.fontSize,
            fontWeight: '600',
            color: colors.text,
            marginBottom: spacing.sm,
        },
        bottomSection: {                 // 새로 추가 (기존 positions 대체)
            flex: 5,                     // 아이콘+이름 : 부품/퍼센트 비율 5:5
            justifyContent: 'space-evenly',
            paddingHorizontal: spacing.xs,
        },
        positionItem: {
            flexDirection: 'row',
            alignItems: 'center',
        },
        positionLabel: {
            color: colors.textSecondary,
            textAlign: 'left',
        },
        positionValue: {
            fontWeight: '600',
            textAlign: 'right',
        },
    });
}
