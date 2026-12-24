import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, Pressable, TouchableOpacity, Alert, ActivityIndicator, AppState } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Header } from '../components';
import { useBlind, CalibrationOutcome } from '../context/BlindContext';
import { CalibrationAxis, CalibrationDirection } from '../services/bleManager';
import { useThemeColors } from '../hooks/useTheme';
import { spacing, borderRadius, typography, ThemeColors } from '../styles/theme';

// 누르는 동안 이동 명령을 다시 보내는 주기. 파이/Nano는 0.6초 안에 다음 명령이
// 안 오면 스스로 멈춘다(데드맨) -- 손 뗌 패킷이 유실되거나 연결이 끊겨도 정지.
const JOG_REPEAT_MS = 200;

type Phase = 'entering' | 'active' | 'not_ready' | 'error' | 'saving';

const AXES: { axis: CalibrationAxis; label: string; colorKey: 'blindUpper' | 'blindLowerFrame' | 'blindLowerBlind' }[] = [
    { axis: 1, label: '상단 블라인드', colorKey: 'blindUpper' },
    { axis: 2, label: '하단 프레임', colorKey: 'blindLowerFrame' },
    { axis: 3, label: '하단 블라인드', colorKey: 'blindLowerBlind' },
];

const ORIGIN_FAIL_MESSAGES: Record<Exclude<CalibrationOutcome, 'ok'>, string> = {
    origin_failed: '하단 블라인드의 원점 등록을 확인하지 못했어요. 하단 본체 연결을 확인한 뒤 다시 눌러주세요.',
    not_ready: '기기가 아직 준비되지 않았어요(하단 동기화 중일 수 있어요). 잠시 후 다시 눌러주세요.',
    not_active: '보정 모드가 해제됐어요. 이 화면을 나갔다가 다시 들어와주세요.',
    timeout: '기기 응답이 없어요. 연결 상태를 확인한 뒤 다시 시도해주세요.',
    disconnected: '기기 연결이 끊어졌어요. 다시 연결한 뒤 처음부터 진행해주세요.',
    error: '기기에 명령을 보내지 못했어요. 연결 상태를 확인해주세요.',
};

export default function CalibrationScreen({ navigation }: any) {
    const colors = useThemeColors();
    const styles = useMemo(() => createStyles(colors), [colors]);
    const insets = useSafeAreaInsets();
    const { blindState, installConfig, enterCalibration, cancelCalibration, calibrationJog, setCalibrationOrigin } = useBlind();
    // 하단 프레임을 상단 블라인드에서 띄워둘 간격(안전거리). 파이가 알려준 값을 그대로 보여준다.
    const gapText = installConfig?.safetyGapMm != null ? `${installConfig.safetyGapMm}mm` : '안전거리';
    const { connection, sensors } = blindState;
    const isConnected = connection.status === 'connected';

    const [phase, setPhase] = useState<Phase>('entering');
    const [message, setMessage] = useState<string | null>(null);
    const [jogging, setJogging] = useState<{ axis: CalibrationAxis; direction: CalibrationDirection } | null>(null);
    // 파이가 보정 모드인지(화면을 나갈 때 취소를 보내야 하는지)
    const activeRef = useRef(false);
    const jogRef = useRef<{ axis: CalibrationAxis; timer: ReturnType<typeof setInterval> } | null>(null);

    const stopJog = useCallback((send: boolean = true) => {
        const jog = jogRef.current;
        if (!jog) return;
        clearInterval(jog.timer);
        jogRef.current = null;
        setJogging(null);
        if (send) calibrationJog(jog.axis, 0);
    }, [calibrationJog]);

    const startJog = (axis: CalibrationAxis, direction: CalibrationDirection) => {
        if (phase !== 'active') return;
        stopJog();
        calibrationJog(axis, direction);
        const timer = setInterval(() => calibrationJog(axis, direction), JOG_REPEAT_MS);
        jogRef.current = { axis, timer };
        setJogging({ axis, direction });
    };

    // 화면에 들어오면(연결돼 있을 때) 보정 모드로 전환
    useEffect(() => {
        if (!isConnected) {
            stopJog(false);
            activeRef.current = false;
            setPhase('error');
            setMessage('기기와 연결되어 있지 않아요. 연결한 뒤 다시 들어와주세요.');
            return;
        }
        let cancelled = false;
        setPhase('entering');
        setMessage(null);
        enterCalibration().then((result) => {
            if (cancelled) {
                if (result === 'ok') cancelCalibration();
                return;
            }
            if (result === 'ok') {
                activeRef.current = true;
                setPhase('active');
            } else if (result === 'not_ready') {
                setPhase('not_ready');
                setMessage('기기가 보정할 준비가 안 됐어요. 창문 높이 설정과 하단 본체 연결(동기화)이 끝났는지 확인해주세요.');
            } else {
                setPhase('error');
                setMessage(ORIGIN_FAIL_MESSAGES[result as Exclude<CalibrationOutcome, 'ok'>] ?? ORIGIN_FAIL_MESSAGES.error);
            }
        });
        return () => { cancelled = true; };
    }, [isConnected]);

    // 화면을 나가면 이동을 멈추고 보정 모드를 취소(원점은 그대로)
    useEffect(() => {
        return () => {
            stopJog();
            if (activeRef.current) {
                activeRef.current = false;
                cancelCalibration();
            }
        };
    }, []);

    // 이동 버튼을 꾹 누르는 중에 앱이 백그라운드로 가면 손 떼는 이벤트가 안 올 수도
    // 있다. 그러면 앱으로 돌아왔을 때 손을 안 대고 있어도 이동 명령이 계속 반복되므로 멈춘다.
    useEffect(() => {
        const sub = AppState.addEventListener('change', (next) => {
            if (next !== 'active') stopJog();
        });
        return () => sub.remove();
    }, [stopJog]);

    const handleSetOrigin = () => {
        Alert.alert(
            '기준 설정 완료',
            `현재 위치를 0,0,0으로 등록할까요?\n\n`
            + `· 상단 블라인드, 하단 블라인드: 맨 위\n`
            + `· 하단 프레임: 상단 블라인드 끝에서 ${gapText} 띄운 위치`,
            [
                { text: '취소', style: 'cancel' },
                {
                    text: '등록',
                    onPress: async () => {
                        stopJog();
                        setPhase('saving');
                        setMessage(null);
                        const result = await setCalibrationOrigin();
                        if (result === 'ok') {
                            activeRef.current = false;
                            Alert.alert(
                                '보정 완료',
                                '현재 위치를 0,0,0으로 등록했어요. 프리셋 위치가 맞는지 한 번 확인해주세요.',
                                [{ text: '확인', onPress: () => navigation.goBack() }]
                            );
                            return;
                        }
                        if (result === 'not_active' || result === 'disconnected') activeRef.current = false;
                        setPhase(activeRef.current ? 'active' : 'error');
                        setMessage(ORIGIN_FAIL_MESSAGES[result]);
                    },
                },
            ]
        );
    };

    const livePositions: Record<CalibrationAxis, number> = {
        1: sensors.upperPosition,
        2: sensors.lowerFramePosition,
        3: sensors.lowerBlindPosition,
    };
    const canMove = phase === 'active';

    return (
        <View style={styles.container}>
            <Header
                title="위치 오차 보정"
                subtitle="원점(0,0,0) 다시 맞추기"
                connection={connection}
                showBack
                onBackPress={() => navigation.goBack()}
            />

            <ScrollView
                style={styles.content}
                contentContainerStyle={[styles.scrollContent, { paddingBottom: insets.bottom + spacing.xl }]}
            >
                <View style={styles.guideCard}>
                    <MaterialCommunityIcons name="information-outline" size={20} color={colors.primary} />
                    <View style={styles.guideContent}>
                        <Text style={styles.guideText}>
                            1. <Text style={styles.bold}>상단 블라인드를 가장 먼저</Text> 맨 위까지 올려주세요.{'\n'}
                            2. 하단 블라인드도 맨 위까지(완전히 감기게) 올려주세요.{'\n'}
                            3. 하단 프레임은 <Text style={styles.bold}>상단 블라인드 끝에서 {gapText} 띄운 위치</Text>에 맞춰주세요.
                            이 위치가 앱의 하단 프레임 0%예요.{'\n'}
                            4. 버튼을 누르는 동안만 천천히 움직이고, 끝에 닿으면 자동으로 멈춰요.{'\n'}
                            5. 다 맞췄으면 '기준 설정 완료'를 눌러주세요.
                        </Text>
                        <Text style={styles.guideNote}>
                            보정 중에는 리모컨·스케줄·일반 제어가 동작하지 않아요.{'\n'}
                            안전거리 검사 없이 움직이니, 서로 부딪히지 않게 보면서 움직여주세요. 안전거리 설정값은 바뀌지 않아요.
                        </Text>
                    </View>
                </View>

                {phase === 'entering' && (
                    <View style={styles.statusRow}>
                        <ActivityIndicator size="small" color={colors.primary} />
                        <Text style={styles.statusText}>보정 모드로 전환 중...</Text>
                    </View>
                )}
                {message && (
                    <View style={styles.messageCard}>
                        <MaterialCommunityIcons name="alert-circle-outline" size={20} color={colors.tintWarningIcon} />
                        <Text style={styles.messageText}>{message}</Text>
                    </View>
                )}

                <View style={styles.axisCard}>
                    {AXES.map(({ axis, label, colorKey }, index) => (
                        <View key={axis} style={[styles.axisRow, index < AXES.length - 1 && styles.axisRowBorder]}>
                            <View style={[styles.axisDot, { backgroundColor: colors[colorKey] }]} />
                            <View style={styles.axisInfo}>
                                <Text style={styles.axisLabel}>{label}</Text>
                                <Text style={styles.axisValue}>현재 {Math.round(livePositions[axis])}%</Text>
                            </View>
                            {([1, 2] as CalibrationDirection[]).map((direction) => {
                                const active = jogging?.axis === axis && jogging.direction === direction;
                                return (
                                    <Pressable
                                        key={direction}
                                        disabled={!canMove}
                                        onPressIn={() => startJog(axis, direction)}
                                        onPressOut={() => stopJog()}
                                        style={[styles.jogButton, active && styles.jogButtonActive, !canMove && styles.disabled]}
                                    >
                                        <MaterialCommunityIcons
                                            name={direction === 1 ? 'chevron-up' : 'chevron-down'}
                                            size={28}
                                            color={active ? '#FFFFFF' : colors.primary}
                                        />
                                    </Pressable>
                                );
                            })}
                        </View>
                    ))}
                </View>

                <TouchableOpacity
                    style={[styles.doneButton, !canMove && styles.disabled]}
                    onPress={handleSetOrigin}
                    disabled={!canMove}
                >
                    {phase === 'saving'
                        ? <ActivityIndicator size="small" color="#FFFFFF" />
                        : <MaterialCommunityIcons name="check-circle-outline" size={22} color="#FFFFFF" />}
                    <Text style={styles.doneText}>{phase === 'saving' ? '등록 중...' : '기준 설정 완료'}</Text>
                </TouchableOpacity>
            </ScrollView>
        </View>
    );
}

function createStyles(colors: ThemeColors) {
    return StyleSheet.create({
        container: { flex: 1, backgroundColor: colors.background },
        content: { flex: 1 },
        scrollContent: { padding: spacing.md },
        guideCard: {
            flexDirection: 'row', gap: spacing.sm,
            backgroundColor: colors.tintPrimaryBg, borderRadius: borderRadius.lg,
            padding: spacing.md, marginBottom: spacing.md,
        },
        guideContent: { flex: 1 },
        guideText: { fontSize: typography.bodySmall.fontSize, color: colors.text, lineHeight: 21 },
        guideNote: { fontSize: typography.caption.fontSize, color: colors.textSecondary, marginTop: spacing.sm },
        bold: { fontWeight: '700' },
        statusRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginBottom: spacing.md },
        statusText: { fontSize: typography.bodySmall.fontSize, color: colors.textSecondary },
        messageCard: {
            flexDirection: 'row', alignItems: 'center', gap: spacing.sm,
            backgroundColor: colors.tintWarningBg, borderColor: colors.tintWarningBorder, borderWidth: 1,
            borderRadius: borderRadius.lg, padding: spacing.md, marginBottom: spacing.md,
        },
        messageText: { flex: 1, fontSize: typography.bodySmall.fontSize, color: colors.tintWarningText },
        axisCard: {
            backgroundColor: colors.surface, borderRadius: borderRadius.lg, marginBottom: spacing.lg,
            shadowColor: '#000', shadowOffset: { width: 0, height: 2 },
            shadowOpacity: 0.05, shadowRadius: 4, elevation: 2,
        },
        axisRow: { flexDirection: 'row', alignItems: 'center', padding: spacing.md, gap: spacing.sm },
        axisRowBorder: { borderBottomWidth: 1, borderBottomColor: colors.surfaceVariant },
        axisDot: { width: 10, height: 10, borderRadius: 5 },
        axisInfo: { flex: 1 },
        axisLabel: { fontSize: typography.body.fontSize, fontWeight: '600', color: colors.text },
        axisValue: { fontSize: typography.caption.fontSize, color: colors.textSecondary, marginTop: 2 },
        jogButton: {
            width: 56, height: 56, borderRadius: borderRadius.md,
            alignItems: 'center', justifyContent: 'center',
            borderWidth: 1, borderColor: colors.primary, backgroundColor: colors.surface,
        },
        jogButtonActive: { backgroundColor: colors.primary },
        disabled: { opacity: 0.4 },
        doneButton: {
            flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm,
            backgroundColor: colors.primary, borderRadius: borderRadius.md, padding: spacing.md,
        },
        doneText: { color: '#FFFFFF', fontSize: typography.body.fontSize, fontWeight: '700' },
    });
}
