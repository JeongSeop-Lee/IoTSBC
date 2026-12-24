import React, { useState, useMemo, useEffect, useRef } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, TextInput, Alert, ActivityIndicator, BackHandler } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useBlind, describePresetSaveFailure } from '../context/BlindContext';
import { Header, StopButton, VisualBlindControl } from '../components';
import { Preset } from '../types';
import { spacing, borderRadius, typography, ThemeColors } from '../styles/theme';
import { useThemeColors } from '../hooks/useTheme';

const ICONS = [
    'weather-sunny',
    'white-balance-sunny',
    'weather-night',
    'movie',
    'book-open-variant',
    'gamepad-variant',
    'sleep',
];

// raw(창 전체 기준) 하단 블라인드 값을 "하단 프레임 아래 남은 공간 기준 상대%"로
// 환산한다. 제어 화면(ControlScreen)·홈 미리보기(VisualBlindPreview)와 같은 공식이라
// 프리셋 화면에 뜨는 값과 프리셋을 실행했을 때 제어/홈 화면에 뜨는 값이 같아진다.
function lowerBlindDisplayPercentOf(lowerBlind: number, lowerFrame: number): number {
    const spaceBelow = 100 - lowerFrame;
    return spaceBelow > 0 ? Math.min(100, Math.round((lowerBlind / spaceBelow) * 100)) : 0;
}

export default function PresetScreen() {
    const colors = useThemeColors();
    const styles = useMemo(() => createStyles(colors), [colors]);
    const insets = useSafeAreaInsets();
    const { blindState, presets, savePresetToDevice, applyPreset, isSavingPreset, setSavingPreset, stopAll } = useBlind();
    const [editingPreset, setEditingPreset] = useState<Preset | null>(null);
    const [tempPreset, setTempPreset] = useState<Preset | null>(null);
    // 위치는 제어 화면과 같은 3D 화면(VisualBlindControl)을 드래그해서 정한다.
    // 3D 화면은 파이와 같은 창 전체 기준(raw) 값으로 움직이므로 tempPreset에 그대로
    // 담는다. 드래그하는 동안에는 편집 화면 스크롤을 잠근다(제어 화면과 같은 방식).
    const [scrollEnabled, setScrollEnabled] = useState(true);
    // 저장 중 화면의 '정지' 버튼. 누르면 STOP을 보내고, 파이가 저장을 'interrupted'로
    // 취소한 결과를 보내면 저장 중 화면이 닫힌다. ref는 handleSave(비동기) 안에서
    // 결과 문구를 고를 때 최신 값을 읽기 위한 것이다.
    const stopRequestedRef = useRef(false);
    const [stopRequested, setStopRequested] = useState(false);
    // isSavingPreset(BlindContext 전역 state)은 파이에 저장 요청을 보낸 뒤 파이가
    // 이동·확인·저장을 마치고 결과를 보내줄 때까지(또는 연결이 끊길 때까지) 켜져 있다. 화면
    // 로컬 state가 아니라 전역으로 두는 이유는, 이 동안 하단 탭 이동(AppNavigator)도
    // 같이 막아야 하기 때문이다 -- 저장 중 제어 화면으로 넘어가 조작하면 어느
    // 값이 실제로 저장될지 애매해지는 문제가 있었다.

    // 저장 중에는 안드로이드 하드웨어 뒤로가기도 막는다 -- 화면을 덮는
    // 오버레이(터치 차단)만으로는 물리 back 버튼 이벤트까지 막을 수 없어서,
    // 이걸 빼먹으면 저장 중에 뒤로가기로 화면을 이탈해버릴 수 있다.
    useEffect(() => {
        if (!isSavingPreset) return;
        const sub = BackHandler.addEventListener('hardwareBackPress', () => true);
        return () => sub.remove();
    }, [isSavingPreset]);

    const handleEdit = (preset: Preset) => {
        // 프리셋은 라즈베리파이에 저장돼야 하는데, BLE가 끊겨 있으면 편집해도
        // 반영할 방법이 없다. 그래서 편집 화면에 들어가기 전, 연필 버튼을
        // 누르는 시점에 막는다(저장 버튼을 눌렀을 때가 아니라).
        if (blindState.connection.status !== 'connected') {
            Alert.alert('기기 연결 필요', '블라인드 기기와 연결한 뒤 다시 시도해주세요.');
            return;
        }
        setEditingPreset(preset);
        setTempPreset({ ...preset });
        setScrollEnabled(true);
    };

    const handleSave = async () => {
        if (!tempPreset) return;

        // 3D 화면 값은 창 전체 기준(raw)이라 그대로 정수로 반올림해서 보낸다. 반올림
        // 때문에 상단이 프레임보다 아래로, 하단 블라인드가 남은 공간보다 길어지지 않게
        // 반올림한 프레임 기준으로 한 번 더 제한한다(파이도 안전 한계로 다시 제한한다).
        const roundedFrame = Math.round(tempPreset.lowerFramePosition);
        const rounded: Preset = {
            ...tempPreset,
            upperPosition: Math.min(Math.round(tempPreset.upperPosition), roundedFrame),
            lowerFramePosition: roundedFrame,
            lowerBlindPosition: Math.min(Math.round(tempPreset.lowerBlindPosition), 100 - roundedFrame),
        };

        // 위치+이름+아이콘을 요청 하나로 파이에 보내고 결과를 기다린다. 이전에는
        // 이름/아이콘을 먼저 보내고(updatePreset) 위치는 따로 저장해서, 위치 저장이
        // 실패해도 이름만 바뀐 프리셋이 남았다. 이제 파이가 저장에 성공했을 때만
        // 셋이 함께 바뀌고, 앱 화면은 파이가 보내주는 목록으로 갱신된다.
        stopRequestedRef.current = false;
        setStopRequested(false);
        setSavingPreset(true);
        try {
            const outcome = await savePresetToDevice(rounded);
            const closeEditor = () => {
                setEditingPreset(null);
                setTempPreset(null);
            };

            switch (outcome.status) {
                case 'ok':
                    closeEditor();
                    Alert.alert('저장 완료', '프리셋이 저장되었습니다.');
                    break;
                case 'failed':
                    // 편집 화면은 그대로 둬서 값을 고치거나 다시 저장할 수 있게 한다.
                    if (outcome.reason === 'interrupted' && stopRequestedRef.current) {
                        Alert.alert('저장 취소', '정지 버튼을 눌러 저장을 취소했어요. 블라인드는 멈춘 위치에 있어요.');
                    } else {
                        Alert.alert('저장 실패', describePresetSaveFailure(outcome.reason));
                    }
                    break;
                case 'disconnected':
                    closeEditor();
                    Alert.alert(
                        '연결 끊김',
                        '기기는 이동과 저장을 계속 진행합니다. 다시 연결되면 저장 결과를 알려드릴게요.'
                    );
                    break;
                case 'timeout':
                    closeEditor();
                    Alert.alert(
                        '저장 확인 지연',
                        '기기에서 아직 결과가 오지 않았어요. 결과가 도착하면 알려드릴게요.'
                    );
                    break;
                case 'no_ack':
                    Alert.alert(
                        '응답 없음',
                        '기기가 저장 요청에 응답하지 않았어요. 기기 프로그램이 최신인지 확인한 뒤 다시 시도해주세요.'
                    );
                    break;
                case 'send_failed':
                    Alert.alert('전송 실패', '저장 요청을 보내지 못했어요. 연결 상태를 확인한 뒤 다시 시도해주세요.');
                    break;
                case 'not_connected':
                    Alert.alert('기기 연결 필요', '블라인드 기기와 연결한 뒤 다시 시도해주세요.');
                    break;
            }
        } finally {
            setSavingPreset(false);
            setStopRequested(false);
        }
    };

    const handleCancel = () => {
        setEditingPreset(null);
        setTempPreset(null);
    };

    // 저장 중(모터 이동~확인) 정지. 제어 화면 긴급 정지처럼 확인 없이 바로 보낸다.
    // 파이는 STOP을 받으면 저장을 취소하고 결과를 보내준다. 여러 번 눌러도 괜찮다.
    const handleStopDuringSave = () => {
        stopRequestedRef.current = true;
        setStopRequested(true);
        stopAll();
    };

    const handleSetCurrentPosition = () => {
        if (tempPreset) {
            // 3D 화면을 지금 블라인드 위치로 옮긴다(창 전체 기준 raw 그대로).
            setTempPreset({
                ...tempPreset,
                upperPosition: blindState.upperBlind.position,
                lowerFramePosition: blindState.lowerBlind.frame.position,
                lowerBlindPosition: blindState.lowerBlind.blind.position,
            });
        }
    };

    if (editingPreset && tempPreset) {
        return (
            <View style={styles.container}>
                <Header
                    title="프리셋 편집"
                    subtitle={`프리셋 ${editingPreset.id}`}
                    showBack
                    onBackPress={handleCancel}
                />

                <ScrollView
                    style={styles.content}
                    contentContainerStyle={[
                        styles.scrollContent,
                        { paddingBottom: insets.bottom + 100 }
                    ]}
                    scrollEnabled={scrollEnabled}
                >
                    {/* 프리셋 이름 */}
                    <View style={styles.inputGroup}>
                        <Text style={styles.inputLabel}>프리셋 이름</Text>
                        <TextInput
                            style={styles.textInput}
                            value={tempPreset.name}
                            onChangeText={(text) => setTempPreset({ ...tempPreset, name: text })}
                            placeholder="프리셋 이름 입력"
                            placeholderTextColor={colors.textDisabled}
                            maxLength={10}
                        />
                    </View>

                    {/* 아이콘 선택 */}
                    <View style={styles.inputGroup}>
                        <Text style={styles.inputLabel}>아이콘</Text>
                        <View style={styles.iconGrid}>
                            {ICONS.map((icon) => (
                                <TouchableOpacity
                                    key={icon}
                                    style={[
                                        styles.iconButton,
                                        tempPreset.icon === icon && styles.iconButtonActive,
                                    ]}
                                    onPress={() => setTempPreset({ ...tempPreset, icon })}
                                >
                                    <MaterialCommunityIcons
                                        name={icon as any}
                                        size={24}
                                        color={tempPreset.icon === icon ? '#FFFFFF' : '#6366F1'}
                                    />
                                </TouchableOpacity>
                            ))}
                        </View>
                    </View>

                    {/* 위치 설정 */}
                    <View style={styles.inputGroup}>
                        <View style={styles.positionHeader}>
                            <Text style={styles.inputLabel}>블라인드 위치</Text>
                            <TouchableOpacity
                                style={styles.currentPositionButton}
                                onPress={handleSetCurrentPosition}
                            >
                                <MaterialCommunityIcons name="crosshairs-gps" size={16} color="#6366F1" />
                                <Text style={styles.currentPositionText}>현재 위치로 설정</Text>
                            </TouchableOpacity>
                        </View>

                        {/* 위치는 제어 화면과 같은 3D 화면을 직접 드래그해서 정한다. 여기서는
                            화면 값만 바뀌고 모터는 움직이지 않는다 -- 저장을 누르면 파이가 이
                            위치로 이동한 뒤 실제 위치를 확인하고 저장한다.
                            숫자는 일부러 보여주지 않는다. 하단 블라인드는 명령 해상도 때문에
                            저장 결과가 1~2% 다를 수 있어서, 숫자를 보여주면 저장 후 카드 값과
                            달라 보인다.
                            setTempPreset(prev => ...) 함수형 업데이트를 쓴다 -- 드래그 한 번에
                            여러 축(밀려난 축 포함)이 연달아 바뀌므로 렌더 시점에 캡처한
                            tempPreset을 스프레드하면 앞에서 바꾼 값이 덮어써진다. */}
                        <VisualBlindControl
                            upperPosition={tempPreset.upperPosition}
                            lowerFramePosition={tempPreset.lowerFramePosition}
                            lowerBlindPosition={tempPreset.lowerBlindPosition}
                            onUpperChange={(v) => setTempPreset(prev => prev ? { ...prev, upperPosition: v } : prev)}
                            onLowerFrameChange={(v) => setTempPreset(prev => prev ? { ...prev, lowerFramePosition: v } : prev)}
                            onLowerBlindChange={(v) => setTempPreset(prev => prev ? { ...prev, lowerBlindPosition: v } : prev)}
                            onInteractionStart={() => setScrollEnabled(false)}
                            onInteractionEnd={() => setScrollEnabled(true)}
                        />
                    </View>

                    {/* 저장/취소 버튼 */}
                    <View style={styles.buttonRow}>
                        <TouchableOpacity
                            style={[styles.cancelButton, isSavingPreset && styles.buttonDisabled]}
                            onPress={handleCancel}
                            disabled={isSavingPreset}
                        >
                            <Text style={styles.cancelButtonText}>취소</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                            style={[styles.saveButton, isSavingPreset && styles.buttonDisabled]}
                            onPress={handleSave}
                            disabled={isSavingPreset}
                        >
                            {isSavingPreset ? (
                                <ActivityIndicator size="small" color="#FFFFFF" />
                            ) : (
                                <MaterialCommunityIcons name="check" size={20} color="#FFFFFF" />
                            )}
                            <Text style={styles.saveButtonText}>
                                {isSavingPreset ? '저장 중...' : '저장'}
                            </Text>
                        </TouchableOpacity>
                    </View>
                </ScrollView>

                {/* 저장 중에는 화면 전체(헤더 뒤로가기 포함)를 덮어서 아무것도
                    건드릴 수 없게 한다 -- 예전에는 저장 중에도 슬라이더를 계속
                    조작할 수 있어서, 모터가 이미 이전 목표로 움직이기 시작한
                    뒤에 값을 또 바꾸면 어느 값이 실제로 저장될지 애매해지는
                    문제가 있었다. */}
                {isSavingPreset && (
                    <View style={styles.savingOverlay}>
                        <View style={styles.savingOverlayCard}>
                            <ActivityIndicator size="large" color="#6366F1" />
                            <Text style={styles.savingOverlayText}>
                                모터를 목표 위치로 이동 중...{'\n'}멈춘 뒤 기기가 위치를 확인하고 저장해요.
                            </Text>
                            <TouchableOpacity
                                style={styles.savingStopButton}
                                onPress={handleStopDuringSave}
                                activeOpacity={0.7}
                            >
                                <MaterialCommunityIcons name="stop-circle" size={20} color="#FFFFFF" />
                                <Text style={styles.savingStopButtonText}>정지</Text>
                            </TouchableOpacity>
                            {stopRequested && (
                                <Text style={styles.savingStopHint}>
                                    정지 요청을 보냈어요. 저장이 취소되면 이 창이 닫혀요.
                                </Text>
                            )}
                        </View>
                    </View>
                )}
            </View>
        );
    }

    return (
        <View style={styles.container}>
            <Header
                title="프리셋 설정"
                subtitle="최대 3개의 프리셋을 설정할 수 있습니다"
            />

            <ScrollView
                style={styles.content}
                contentContainerStyle={[
                    styles.scrollContent,
                    { paddingBottom: insets.bottom + 80 }
                ]}
            >
                {presets.map((preset) => (
                    <View key={preset.id} style={styles.presetCard}>
                        <View style={styles.presetHeader}>
                            <View style={styles.presetIcon}>
                                <MaterialCommunityIcons
                                    name={(preset.icon || 'blinds') as any}
                                    size={28}
                                    color="#6366F1"
                                />
                            </View>
                            <View style={styles.presetInfo}>
                                <Text style={styles.presetName}>{preset.name}</Text>
                                <Text style={styles.presetId}>프리셋 {preset.id}</Text>
                            </View>
                            <View style={styles.presetActions}>
                                <TouchableOpacity
                                    style={styles.actionButton}
                                    onPress={() => applyPreset(preset)}
                                >
                                    <MaterialCommunityIcons name="play" size={20} color="#10B981" />
                                </TouchableOpacity>
                                <TouchableOpacity
                                    style={styles.actionButton}
                                    onPress={() => handleEdit(preset)}
                                >
                                    <MaterialCommunityIcons name="pencil" size={20} color="#6366F1" />
                                </TouchableOpacity>
                            </View>
                        </View>

                        <View style={styles.presetPositions}>
                            {/* preset.upperPosition은 raw(하드웨어로 그대로 보내는 절대값)로
                                저장되지만, 다른 화면(제어/홈)에서는 "하단 프레임 기준 상대%"로
                                보여준다. 여기서 raw 값을 그대로 보여주면 실제로 프리셋을
                                적용했을 때 화면에 뜨는 값과 달라 보인다(예: 상단/하단 프레임을
                                둘 다 50%로 저장한 프리셋이 raw 그대로면 "50%"로 보이지만,
                                실제 적용 후에는 상대%로 환산돼 100%로 보임) — 그래서 여기서도
                                같은 공식으로 환산해서 보여준다. 하단 블라인드도 같은 이유로
                                "하단 프레임 아래 남은 공간 기준 상대%"로 환산한다. */}
                            <PresetPositionBar
                                label="상단 블라인드"
                                value={
                                    preset.lowerFramePosition > 0
                                        ? Math.min(100, Math.round((preset.upperPosition / preset.lowerFramePosition) * 100))
                                        : 0
                                }
                                color="#6366F1"
                            />
                            <PresetPositionBar
                                label="하단 프레임"
                                value={preset.lowerFramePosition}
                                color="#8B5CF6"
                            />
                            <PresetPositionBar
                                label="하단 블라인드"
                                value={lowerBlindDisplayPercentOf(preset.lowerBlindPosition, preset.lowerFramePosition)}
                                color="#A78BFA"
                            />
                        </View>
                    </View>
                ))}

                {/* 목록의 ▶로 실행한 프리셋을 이 화면에서 바로 멈출 수 있게 둔다 */}
                <StopButton style={styles.stopButton} />

                {/* 안내 */}
                <View style={styles.tipCard}>
                    <MaterialCommunityIcons name="lightbulb-outline" size={20} color={colors.tintWarningIcon} />
                    <View style={styles.tipContent}>
                        <Text style={styles.tipTitle}>프리셋 사용 팁</Text>
                        <Text style={styles.tipText}>
                            • 자주 사용하는 블라인드 위치를 저장하세요{'\n'}
                            • 홈 화면에서 빠르게 프리셋을 실행할 수 있습니다{'\n'}
                            • 스케줄에서 프리셋을 자동 실행하도록 설정할 수 있습니다
                        </Text>
                    </View>
                </View>
            </ScrollView>
        </View>
    );
}

// 프리셋 위치 바
interface PresetPositionBarProps {
    label: string;
    value: number;
    color: string;
}

function PresetPositionBar({ label, value, color }: PresetPositionBarProps) {
    const colors = useThemeColors();
    const styles = useMemo(() => createStyles(colors), [colors]);
    return (
        <View style={styles.positionBarItem}>
            <Text style={styles.positionBarLabel}>{label}</Text>
            <View style={styles.positionBar}>
                <View style={[styles.positionBarFill, { flex: value, backgroundColor: color }]} />
                <View style={{ flex: 100 - value }} />
            </View>
            <Text style={[styles.positionBarValue, { color }]}>{value}%</Text>
        </View>
    );
}

function createStyles(colors: ThemeColors) {
    return StyleSheet.create({
        container: {
            flex: 1,
            backgroundColor: colors.background,
        },
        content: {
            flex: 1,
        },
        scrollContent: {
            padding: spacing.md,
        },
        stopButton: {
            marginBottom: spacing.md,
        },
        presetCard: {
            backgroundColor: colors.surface,
            borderRadius: borderRadius.lg,
            padding: spacing.md,
            marginBottom: spacing.md,
            shadowColor: '#000',
            shadowOffset: { width: 0, height: 2 },
            shadowOpacity: 0.05,
            shadowRadius: 4,
            elevation: 2,
        },
        presetHeader: {
            flexDirection: 'row',
            alignItems: 'center',
            marginBottom: spacing.md,
        },
        presetIcon: {
            width: 48,
            height: 48,
            borderRadius: 24,
            backgroundColor: colors.tintPrimaryBg,
            justifyContent: 'center',
            alignItems: 'center',
            marginRight: spacing.md,
        },
        presetInfo: {
            flex: 1,
        },
        presetName: {
            fontSize: typography.body.fontSize,
            fontWeight: '600',
            color: colors.text,
        },
        presetId: {
            fontSize: typography.caption.fontSize,
            color: colors.textSecondary,
        },
        presetActions: {
            flexDirection: 'row',
            gap: spacing.sm,
        },
        actionButton: {
            width: 40,
            height: 40,
            borderRadius: 20,
            backgroundColor: colors.surfaceVariant,
            justifyContent: 'center',
            alignItems: 'center',
        },
        presetPositions: {
            gap: spacing.sm,
        },
        positionBarItem: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.sm,
        },
        positionBarLabel: {
            fontSize: typography.caption.fontSize,
            color: colors.textSecondary,
            width: 70,
        },
        positionBar: {
            flex: 1,
            height: 6,
            backgroundColor: colors.border,
            borderRadius: 3,
            overflow: 'hidden',
            flexDirection: 'row',
        },
        positionBarFill: {
            height: 6,
            borderRadius: 3,
        },
        positionBarValue: {
            fontSize: typography.caption.fontSize,
            fontWeight: '600',
            width: 35,
            textAlign: 'right',
        },
        tipCard: {
            flexDirection: 'row',
            backgroundColor: colors.tintWarningBg,
            borderRadius: borderRadius.lg,
            padding: spacing.md,
            gap: spacing.sm,
        },
        tipContent: {
            flex: 1,
        },
        tipTitle: {
            fontSize: typography.bodySmall.fontSize,
            fontWeight: '600',
            color: colors.tintWarningIcon,
            marginBottom: spacing.xs,
        },
        tipText: {
            fontSize: typography.caption.fontSize,
            color: colors.tintWarningText,
            lineHeight: 18,
        },
        inputGroup: {
            marginBottom: spacing.lg,
        },
        inputLabel: {
            fontSize: typography.body.fontSize,
            fontWeight: '600',
            color: colors.text,
            marginBottom: spacing.sm,
        },
        textInput: {
            backgroundColor: colors.surface,
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: borderRadius.md,
            padding: spacing.md,
            fontSize: typography.body.fontSize,
            color: colors.text,
        },
        iconGrid: {
            flexDirection: 'row',
            flexWrap: 'wrap',
            gap: spacing.sm,
        },
        iconButton: {
            width: 48,
            height: 48,
            borderRadius: 24,
            backgroundColor: colors.tintPrimaryBg,
            justifyContent: 'center',
            alignItems: 'center',
        },
        iconButtonActive: {
            backgroundColor: '#6366F1',
        },
        positionHeader: {
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: spacing.sm,
        },
        currentPositionButton: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.xs,
            paddingHorizontal: spacing.sm,
            paddingVertical: spacing.xs,
            backgroundColor: colors.tintPrimaryBg,
            borderRadius: borderRadius.sm,
        },
        currentPositionText: {
            fontSize: typography.caption.fontSize,
            color: '#6366F1',
            fontWeight: '500',
        },
        savingOverlay: {
            ...StyleSheet.absoluteFillObject,
            backgroundColor: 'rgba(15, 23, 42, 0.45)',
            justifyContent: 'center',
            alignItems: 'center',
            zIndex: 100,
            // ⚠️ elevation은 여기 없어도 된다 -- Header/ScrollView 다음 마지막
            // 자식으로 렌더링되는 순간 이미 최상단이라 그림자 계산이 따로
            // 필요 없다. 100은 물론 24로 낮춰도 안드로이드(삼성 One UI)에서
            // 화면 전체에 밝은 띠/영역이 생기는 렌더링 아티팩트가 재현됐다 --
            // 값을 줄이는 걸로는 해결이 안 되고, elevation 자체를 완전히
            // 빼야(그림자 계산 경로를 안 타야) 사라진다.
        },
        savingOverlayCard: {
            backgroundColor: colors.surface,
            borderRadius: borderRadius.lg,
            paddingVertical: spacing.lg,
            paddingHorizontal: spacing.xl,
            alignItems: 'center',
            gap: spacing.md,
            maxWidth: 280,
            shadowColor: '#000',
            shadowOffset: { width: 0, height: 4 },
            shadowOpacity: 0.2,
            shadowRadius: 12,
            elevation: 8,
        },
        savingOverlayText: {
            fontSize: typography.bodySmall.fontSize,
            color: colors.text,
            textAlign: 'center',
            lineHeight: 20,
        },
        // 저장 중 정지 버튼 -- 제어 화면 긴급 정지와 같은 색. 오버레이 위라서
        // 그림자(elevation)는 넣지 않는다(위 savingOverlay 주석의 렌더링 문제).
        savingStopButton: {
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: spacing.sm,
            backgroundColor: '#EF4444',
            borderRadius: borderRadius.md,
            paddingVertical: spacing.sm,
            paddingHorizontal: spacing.xl,
            alignSelf: 'stretch',
        },
        savingStopButtonText: {
            color: '#FFFFFF',
            fontSize: typography.button.fontSize,
            fontWeight: '700',
        },
        savingStopHint: {
            fontSize: typography.caption.fontSize,
            color: colors.textSecondary,
            textAlign: 'center',
        },
        buttonRow: {
            flexDirection: 'row',
            gap: spacing.md,
            marginTop: spacing.md,
        },
        buttonDisabled: {
            opacity: 0.6,
        },
        cancelButton: {
            flex: 1,
            padding: spacing.md,
            borderRadius: borderRadius.md,
            backgroundColor: colors.surfaceVariant,
            alignItems: 'center',
        },
        cancelButtonText: {
            fontSize: typography.button.fontSize,
            fontWeight: '600',
            color: colors.textSecondary,
        },
        saveButton: {
            flex: 2,
            flexDirection: 'row',
            padding: spacing.md,
            borderRadius: borderRadius.md,
            backgroundColor: '#6366F1',
            alignItems: 'center',
            justifyContent: 'center',
            gap: spacing.sm,
        },
        saveButtonText: {
            fontSize: typography.button.fontSize,
            fontWeight: '600',
            color: '#FFFFFF',
        },
    });
}
