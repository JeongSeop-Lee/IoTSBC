import React, { useMemo } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, Alert } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useBlind } from '../context/BlindContext';
import { Header, PresetCard, StatusIndicator, StopButton, VisualBlindPreview } from '../components';
import { spacing, borderRadius, typography, ThemeColors } from '../styles/theme';
import { useThemeColors } from '../hooks/useTheme';

export default function HomeScreen({ navigation }: any) {
    const colors = useThemeColors();
    const styles = useMemo(() => createStyles(colors), [colors]);
    const insets = useSafeAreaInsets();
    const { blindState, presets, applyPreset, scanAndConnect, disconnectDevice, isSavingPreset, installConfig } = useBlind();

    const { connection, sensors } = blindState;

    // 하단 탭(제어/프리셋/스케줄)은 연결 전 탭 전환 자체를 막아두지만, 홈
    // 화면 안의 "상세 제어"/"편집" 버튼은 탭이 아니라 직접 navigate라서
    // 별도로 같은 체크를 해줘야 우회되지 않는다. 프리셋 저장 중(isSavingPreset)에도
    // 마찬가지로 다른 화면으로 못 넘어가게 막는다(AppNavigator의 탭 이동 차단과 동일한 이유).
    const navigateIfConnected = (screen: string) => {
        if (isSavingPreset) return;
        if (connection.status !== 'connected') {
            Alert.alert('기기 연결 필요', '블라인드 기기와 연결한 뒤 다시 시도해주세요.');
            return;
        }
        navigation.navigate(screen);
    };

    // 연결 해제는 실수로 누르면 바로 다른 사람이 연결해 갈 수 있으므로 한 번 확인한다.
    // 프리셋 저장 중에는 끊으면 저장이 깨지므로 막는다(다른 화면 이동 차단과 같은 이유).
    const confirmDisconnect = () => {
        if (isSavingPreset) return;
        Alert.alert(
            '연결 해제',
            '블라인드 기기와의 연결을 해제할까요?\n해제하면 다른 사람이 연결할 수 있습니다.',
            [
                { text: '취소', style: 'cancel' },
                { text: '연결 해제', style: 'destructive', onPress: disconnectDevice },
            ]
        );
    };

    return (
        <View style={styles.container}>
            <Header
                title="IoTSBC"
                subtitle="스마트 블라인드 제어"
                connection={connection}
            />

            <ScrollView
                style={styles.content}
                contentContainerStyle={[
                    styles.scrollContent,
                    { paddingBottom: insets.bottom + 80 }
                ]}
                showsVerticalScrollIndicator={false}
            >
                {/* 파이에 창문 높이가 없으면(입력창에서 '나중에'를 누른 경우 등) 구동이
                    막혀 있다는 걸 알려주고 설정 화면으로 안내한다 */}
                {connection.status === 'connected' && installConfig?.heightMm === null && (
                    <TouchableOpacity style={styles.setupBanner} onPress={() => navigation.navigate('Settings')}>
                        <MaterialCommunityIcons name="alert-outline" size={20} color={colors.tintWarningIcon} />
                        <Text style={styles.setupBannerText}>창문 높이가 설정되지 않아 블라인드를 움직일 수 없어요.</Text>
                        <Text style={styles.setupBannerAction}>설정하기</Text>
                    </TouchableOpacity>
                )}

                {/* 현재 상태 카드 */}
                <View style={styles.statusCard}>
                    <Text style={styles.sectionTitle}>현재 블라인드 상태</Text>

                    {/* 프리셋을 누르면 목표값으로 낙관적 반영하지 않고, 파이가
                        보내주는 실시간 위치(sensors.*)를 그대로 따라간다 --
                        제어 화면의 즉시 반영/유예 시간 로직과는 별개다. */}
                    <VisualBlindPreview
                        upperPosition={sensors.upperPosition}
                        lowerFramePosition={sensors.lowerFramePosition}
                        lowerBlindPosition={sensors.lowerBlindPosition}
                    />

                    {/* 제어 화면으로 이동 버튼 */}
                    <TouchableOpacity
                        style={styles.controlButton}
                        onPress={() => navigateIfConnected('Control')}
                    >
                        <MaterialCommunityIcons name="tune-vertical" size={20} color="#FFFFFF" />
                        <Text style={styles.controlButtonText}>상세 제어</Text>
                    </TouchableOpacity>
                </View>

                {/* 빠른 프리셋 */}
                <View style={styles.section}>
                    <View style={styles.sectionHeader}>
                        <Text style={styles.sectionTitle}>빠른 프리셋</Text>
                        <TouchableOpacity onPress={() => navigateIfConnected('Preset')}>
                            <Text style={styles.moreText}>편집</Text>
                        </TouchableOpacity>
                    </View>

                    <View style={styles.presetGrid}>
                        {presets.map((preset) => (
                            <View key={preset.id} style={styles.presetItem}>
                                <PresetCard
                                    preset={preset}
                                    onPress={() => applyPreset(preset)}
                                />
                            </View>
                        ))}
                    </View>

                    {/* 프리셋 실행 중에도 이 화면에서 바로 멈출 수 있게 둔다 */}
                    <StopButton style={styles.stopButton} />
                </View>

                {/* 연결 상태 상세 */}
                <View style={styles.section}>
                    <Text style={styles.sectionTitle}>연결 상태</Text>
                    <View style={styles.connectionCard}>
                        <StatusIndicator connection={connection} />

                        {connection.status === 'disconnected' && (
                            <TouchableOpacity style={styles.reconnectButton} onPress={scanAndConnect}>
                                <MaterialCommunityIcons name="refresh" size={18} color="#6366F1" />
                                <Text style={styles.reconnectText}>다시 연결</Text>
                            </TouchableOpacity>
                        )}

                        {connection.status === 'connected' && (
                            <TouchableOpacity
                                style={[styles.disconnectButton, isSavingPreset && styles.buttonDisabled]}
                                onPress={confirmDisconnect}
                                disabled={isSavingPreset}
                            >
                                <MaterialCommunityIcons name="bluetooth-off" size={18} color={colors.error} />
                                <Text style={styles.disconnectText}>연결 해제</Text>
                            </TouchableOpacity>
                        )}
                    </View>
                </View>

            </ScrollView>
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
        statusCard: {
            backgroundColor: colors.surface,
            borderRadius: borderRadius.lg,
            padding: spacing.lg,
            marginBottom: spacing.md,
            shadowColor: '#000',
            shadowOffset: { width: 0, height: 2 },
            shadowOpacity: 0.05,
            shadowRadius: 8,
            elevation: 3,
        },
        controlButton: {
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: '#6366F1',
            borderRadius: borderRadius.md,
            padding: spacing.md,
            marginTop: spacing.lg,
            gap: spacing.sm,
        },
        controlButtonText: {
            color: '#FFFFFF',
            fontSize: typography.button.fontSize,
            fontWeight: '600',
        },
        section: {
            marginBottom: spacing.md,
        },
        sectionHeader: {
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: spacing.sm,
        },
        sectionTitle: {
            fontSize: typography.h3.fontSize,
            fontWeight: '600',
            color: colors.text,
        },
        moreText: {
            fontSize: typography.bodySmall.fontSize,
            color: '#6366F1',
            fontWeight: '500',
        },
        presetGrid: {
            flexDirection: 'row',
            gap: spacing.sm,
        },
        presetItem: {
            flex: 1,
        },
        stopButton: {
            marginTop: spacing.md,
        },
        connectionCard: {
            backgroundColor: colors.surface,
            borderRadius: borderRadius.lg,
            padding: spacing.md,
        },
        reconnectButton: {
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            marginTop: spacing.md,
            padding: spacing.sm,
            borderWidth: 1,
            borderColor: '#6366F1',
            borderRadius: borderRadius.md,
            gap: spacing.xs,
        },
        reconnectText: {
            color: '#6366F1',
            fontWeight: '500',
        },
        disconnectButton: {
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            marginTop: spacing.md,
            padding: spacing.sm,
            borderWidth: 1,
            borderColor: colors.error,
            borderRadius: borderRadius.md,
            gap: spacing.xs,
        },
        disconnectText: {
            color: colors.error,
            fontWeight: '500',
        },
        buttonDisabled: {
            opacity: 0.4,
        },
        setupBanner: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.sm,
            padding: spacing.md,
            marginBottom: spacing.md,
            borderRadius: borderRadius.lg,
            borderWidth: 1,
            backgroundColor: colors.tintWarningBg,
            borderColor: colors.tintWarningBorder,
        },
        setupBannerText: {
            flex: 1,
            fontSize: typography.bodySmall.fontSize,
            color: colors.tintWarningText,
        },
        setupBannerAction: {
            fontSize: typography.bodySmall.fontSize,
            fontWeight: '700',
            color: colors.tintWarningText,
        },
    });
}
