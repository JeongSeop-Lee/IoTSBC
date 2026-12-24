import React, { useMemo, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, Switch, Alert } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNavigation } from '@react-navigation/native';
import { Header, WindowHeightModal } from '../components';
import { useBlind } from '../context/BlindContext';
import { useThemeColors } from '../hooks/useTheme';
import { spacing, borderRadius, typography, ThemeColors } from '../styles/theme';

export default function SettingsScreen() {
    const insets = useSafeAreaInsets();
    const { blindState, settings, updateSettings, getConnectedDeviceInfo, installConfig, setWindowHeight } = useBlind();
    const [heightModalVisible, setHeightModalVisible] = useState(false);
    const navigation = useNavigation<any>();
    const isConnected = blindState.connection.status === 'connected';
    const colors = useThemeColors();
    const styles = useMemo(() => createStyles(colors), [colors]);

    const handleDeviceInfo = () => {
        const device = getConnectedDeviceInfo();
        const isConnected = blindState.connection.status === 'connected';
        Alert.alert(
            '기기 정보',
            `기기 이름: ${isConnected && device?.name ? device.name : '연결 안 됨'}\n` +
            `기기 ID: ${isConnected && device?.id ? device.id : '-'}\n` +
            `연결 상태: ${isConnected ? '연결됨' : '연결 안 됨'}`,
            [{ text: '확인' }]
        );
    };

    // 창문 높이는 파이에 저장되는 값이라 연결돼 있고, 파이가 현재 값을 알려준 뒤에만 수정할 수 있다.
    const handleWindowHeight = () => {
        if (!isConnected) {
            Alert.alert('기기 연결 필요', '블라인드 기기와 연결한 뒤 다시 시도해주세요.');
            return;
        }
        if (!installConfig) {
            Alert.alert(
                '설치값 확인 불가',
                '기기에서 설치값을 읽지 못했어요. 기기 프로그램이 최신인지 확인한 뒤 다시 시도해주세요.'
            );
            return;
        }
        setHeightModalVisible(true);
    };

    const handleCalibration = () => {
        if (!isConnected) {
            Alert.alert('기기 연결 필요', '블라인드 기기와 연결한 뒤 다시 시도해주세요.');
            return;
        }
        navigation.navigate('Calibration');
    };

    const windowHeightDescription = !isConnected
        ? '기기 연결 후 확인할 수 있어요'
        : !installConfig
            ? '기기에서 값을 읽지 못했어요'
            : installConfig.heightMm === null
                ? '미설정 — 블라인드를 움직일 수 없어요'
                : '상단 기준점부터 바닥까지의 높이';

    return (
        <View style={styles.container}>
            <Header
                title="설정"
                subtitle="앱 및 기기 설정"
            />

            <ScrollView
                style={styles.content}
                contentContainerStyle={[
                    styles.scrollContent,
                    { paddingBottom: insets.bottom + 80 }
                ]}
            >
                {/* 앱 설정 */}
                <View style={styles.section}>
                    <Text style={styles.sectionTitle}>앱 설정</Text>

                    <View style={styles.settingsCard}>
                        <SettingItem
                            colors={colors}
                            icon="theme-light-dark"
                            label="다크 모드"
                            description="어두운 화면으로 전환합니다"
                        >
                            <Switch
                                value={settings.darkMode}
                                onValueChange={(value) => updateSettings({ darkMode: value })}
                                trackColor={{ false: colors.border, true: colors.primaryLight }}
                                thumbColor={settings.darkMode ? colors.primary : colors.surface}
                            />
                        </SettingItem>

                        <SettingItem
                            colors={colors}
                            icon="bell-outline"
                            label="알림"
                            description="스케줄 실행 및 상태 변경 알림"
                            last
                        >
                            <Switch
                                value={settings.notifications}
                                onValueChange={(value) => updateSettings({ notifications: value })}
                                trackColor={{ false: colors.border, true: colors.primaryLight }}
                                thumbColor={settings.notifications ? colors.primary : colors.surface}
                            />
                        </SettingItem>
                    </View>
                </View>

                {/* 연결 설정 */}
                <View style={styles.section}>
                    <Text style={styles.sectionTitle}>연결 설정</Text>

                    <View style={styles.settingsCard}>
                        <SettingItem
                            colors={colors}
                            icon="wifi"
                            label="자동 연결"
                            description="앱 시작 시 자동으로 기기에 연결합니다"
                        >
                            <Switch
                                value={settings.autoConnect}
                                onValueChange={(value) => updateSettings({ autoConnect: value })}
                                trackColor={{ false: colors.border, true: colors.primaryLight }}
                                thumbColor={settings.autoConnect ? colors.primary : colors.surface}
                            />
                        </SettingItem>

                        <TouchableOpacity onPress={handleDeviceInfo}>
                            <SettingItem
                                colors={colors}
                                icon="information-outline"
                                label="기기 정보"
                                description="연결된 기기의 상세 정보"
                                last
                            >
                                <MaterialCommunityIcons name="chevron-right" size={24} color={colors.textDisabled} />
                            </SettingItem>
                        </TouchableOpacity>
                    </View>
                </View>

                {/* 기기 설치값 */}
                <View style={styles.section}>
                    <Text style={styles.sectionTitle}>기기 설치값</Text>

                    <View style={styles.settingsCard}>
                        <TouchableOpacity onPress={handleWindowHeight}>
                            <SettingItem
                                colors={colors}
                                icon="arrow-expand-vertical"
                                label="창문 높이"
                                description={windowHeightDescription}
                            >
                                {isConnected && installConfig?.heightMm != null && (
                                    <Text style={styles.settingValue}>{installConfig.heightMm} mm</Text>
                                )}
                                <MaterialCommunityIcons name="chevron-right" size={24} color={colors.textDisabled} />
                            </SettingItem>
                        </TouchableOpacity>

                        <TouchableOpacity onPress={handleCalibration}>
                            <SettingItem
                                colors={colors}
                                icon="crosshairs-gps"
                                label="위치 오차 보정"
                                description="앱 표시와 실제 위치가 다를 때 원점(0,0,0)을 다시 맞춥니다"
                                last
                            >
                                <MaterialCommunityIcons name="chevron-right" size={24} color={colors.textDisabled} />
                            </SettingItem>
                        </TouchableOpacity>
                    </View>
                </View>

                {/* 앱 정보 */}
                <View style={styles.appInfo}>
                    <Text style={styles.appName}>IoTSBC</Text>
                    <Text style={styles.appVersion}>IoT Smart Blind Controller</Text>
                    <Text style={styles.appVersion}>앱 버전 1.0.0</Text>
                </View>
            </ScrollView>

            <WindowHeightModal
                visible={heightModalVisible && isConnected && installConfig !== null}
                mode={installConfig?.heightMm == null ? 'initial' : 'edit'}
                currentHeightMm={installConfig?.heightMm ?? null}
                minAllowedMm={installConfig?.minAllowedMm ?? null}
                onClose={() => setHeightModalVisible(false)}
                onSubmit={setWindowHeight}
            />
        </View>
    );
}

// 설정 아이템 컴포넌트
interface SettingItemProps {
    colors: ThemeColors;
    icon: string;
    label: string;
    description: string;
    children?: React.ReactNode;
    last?: boolean;
}

function SettingItem({ colors, icon, label, description, children, last = false }: SettingItemProps) {
    const styles = useMemo(() => createStyles(colors), [colors]);
    return (
        <View style={[styles.settingItem, !last && styles.settingItemBorder]}>
            <View style={styles.settingIcon}>
                <MaterialCommunityIcons name={icon as any} size={22} color={colors.primary} />
            </View>
            <View style={styles.settingContent}>
                <Text style={styles.settingLabel}>{label}</Text>
                <Text style={styles.settingDescription}>{description}</Text>
            </View>
            <View style={styles.settingAction}>
                {children}
            </View>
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
        section: {
            marginBottom: spacing.lg,
        },
        sectionTitle: {
            fontSize: typography.bodySmall.fontSize,
            fontWeight: '600',
            color: colors.textSecondary,
            textTransform: 'uppercase',
            letterSpacing: 0.5,
            marginBottom: spacing.sm,
            marginLeft: spacing.xs,
        },
        settingsCard: {
            backgroundColor: colors.surface,
            borderRadius: borderRadius.lg,
            overflow: 'hidden',
            shadowColor: '#000',
            shadowOffset: { width: 0, height: 2 },
            shadowOpacity: 0.05,
            shadowRadius: 4,
            elevation: 2,
        },
        settingItem: {
            flexDirection: 'row',
            alignItems: 'center',
            padding: spacing.md,
        },
        settingItemBorder: {
            borderBottomWidth: 1,
            borderBottomColor: colors.surfaceVariant,
        },
        settingIcon: {
            width: 40,
            height: 40,
            borderRadius: 20,
            backgroundColor: colors.tintPrimaryBg,
            justifyContent: 'center',
            alignItems: 'center',
            marginRight: spacing.md,
        },
        settingContent: {
            flex: 1,
        },
        settingLabel: {
            fontSize: typography.body.fontSize,
            fontWeight: '500',
            color: colors.text,
        },
        settingDescription: {
            fontSize: typography.caption.fontSize,
            color: colors.textSecondary,
            marginTop: 2,
        },
        settingAction: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.xs,
        },
        settingValue: {
            fontSize: typography.body.fontSize,
            fontWeight: '600',
            color: colors.primary,
        },

        appInfo: {
            alignItems: 'center',
            paddingVertical: spacing.xl,
        },
        appName: {
            fontSize: typography.h2.fontSize,
            fontWeight: '700',
            color: colors.primary,
        },
        appVersion: {
            fontSize: typography.bodySmall.fontSize,
            color: colors.textSecondary,
            marginTop: spacing.xs,
        },
    });
}
