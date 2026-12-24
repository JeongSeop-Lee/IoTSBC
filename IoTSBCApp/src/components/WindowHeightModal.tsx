import React, { useEffect, useMemo, useState } from 'react';
import {
    View, Text, StyleSheet, Modal, TextInput, TouchableOpacity,
    ActivityIndicator, KeyboardAvoidingView, Platform,
} from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useThemeColors } from '../hooks/useTheme';
import { spacing, borderRadius, typography, ThemeColors } from '../styles/theme';
import { WINDOW_HEIGHT_MAX_MM } from '../services/bleManager';
import type { WindowHeightResult } from '../context/BlindContext';

interface WindowHeightModalProps {
    visible: boolean;
    /** initial: 파이에 높이가 없을 때(새 설치) 자동으로 뜨는 입력창 / edit: 설정에서 수정 */
    mode: 'initial' | 'edit';
    currentHeightMm: number | null;
    /** 파이가 알려준 입력 가능 최소 높이(이상). null이면 앱에서는 하한을 검사하지 않고 파이 검증에 맡긴다. */
    minAllowedMm: number | null;
    onClose: () => void;
    onSubmit: (heightMm: number) => Promise<WindowHeightResult>;
}

const RESULT_MESSAGES: Record<Exclude<WindowHeightResult, 'ok'>, string> = {
    rejected: '기기가 이 값을 거부했어요. 하단 본체 높이와 안전거리를 고려한 최소 높이보다 커야 해요.',
    error: '기기에서 설정을 저장하지 못했어요. 잠시 후 다시 시도해주세요.',
    timeout: '기기 응답이 없어요. 연결 상태를 확인한 뒤 현재 값을 다시 확인해주세요.',
    disconnected: '기기 연결이 끊어졌어요. 다시 연결한 뒤 시도해주세요.',
};

export default function WindowHeightModal({
    visible, mode, currentHeightMm, minAllowedMm, onClose, onSubmit,
}: WindowHeightModalProps) {
    const colors = useThemeColors();
    const styles = useMemo(() => createStyles(colors), [colors]);
    const [text, setText] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [submitting, setSubmitting] = useState(false);

    // 열릴 때마다 현재 값으로 초기화
    useEffect(() => {
        if (visible) {
            setText(currentHeightMm !== null ? String(currentHeightMm) : '');
            setError(null);
            setSubmitting(false);
        }
    }, [visible]);

    const validate = (value: string): number | string => {
        if (!/^\d+$/.test(value)) return '숫자(mm)만 입력해주세요.';
        const mm = Number(value);
        if (mm < 1 || mm > WINDOW_HEIGHT_MAX_MM) return `1 ~ ${WINDOW_HEIGHT_MAX_MM} mm 범위로 입력해주세요.`;
        if (minAllowedMm !== null && mm < minAllowedMm) return `${minAllowedMm} mm 이상이어야 해요.`;
        return mm;
    };

    const handleSubmit = async () => {
        const checked = validate(text.trim());
        if (typeof checked === 'string') {
            setError(checked);
            return;
        }
        if (mode === 'edit' && checked === currentHeightMm) {
            onClose();
            return;
        }
        setError(null);
        setSubmitting(true);
        const result = await onSubmit(checked);
        setSubmitting(false);
        if (result === 'ok') {
            onClose();
        } else {
            setError(RESULT_MESSAGES[result]);
        }
    };

    const isInitial = mode === 'initial';

    return (
        <Modal
            visible={visible}
            transparent
            animationType="fade"
            onRequestClose={() => { if (!submitting) onClose(); }}
        >
            <KeyboardAvoidingView
                style={styles.backdrop}
                behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            >
                <View style={styles.card}>
                    <View style={styles.titleRow}>
                        <MaterialCommunityIcons name="arrow-expand-vertical" size={22} color={colors.primary} />
                        <Text style={styles.title}>{isInitial ? '창문 높이 입력' : '창문 높이 수정'}</Text>
                    </View>

                    <Text style={styles.description}>
                        {isInitial
                            ? '기기에 창문 높이가 아직 없어요. 입력하기 전에는 블라인드를 움직일 수 없어요.'
                            : '저장하면 블라인드가 잠시 멈춘 뒤 새 높이가 적용돼요. 현재 위치와 원점(0,0,0)은 그대로 유지돼요.'}
                    </Text>
                    <Text style={styles.hint}>
                        상단 고정부 아래 기준점부터 바닥까지의 높이를 mm 단위로 입력해주세요.
                    </Text>

                    <View style={[styles.inputRow, error ? styles.inputRowError : null]}>
                        <TextInput
                            style={styles.input}
                            value={text}
                            onChangeText={(value) => { setText(value.replace(/[^0-9]/g, '')); setError(null); }}
                            keyboardType="number-pad"
                            placeholder={minAllowedMm !== null ? `${minAllowedMm} 이상` : '예: 1500'}
                            placeholderTextColor={colors.textDisabled}
                            maxLength={5}
                            editable={!submitting}
                            autoFocus
                        />
                        <Text style={styles.unit}>mm</Text>
                    </View>

                    {error ? <Text style={styles.errorText}>{error}</Text> : null}

                    <View style={styles.buttonRow}>
                        <TouchableOpacity
                            style={[styles.button, styles.secondaryButton]}
                            onPress={onClose}
                            disabled={submitting}
                        >
                            <Text style={styles.secondaryText}>{isInitial ? '나중에' : '취소'}</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                            style={[styles.button, styles.primaryButton, submitting && styles.buttonDisabled]}
                            onPress={handleSubmit}
                            disabled={submitting}
                        >
                            {submitting
                                ? <ActivityIndicator size="small" color="#FFFFFF" />
                                : <Text style={styles.primaryText}>저장</Text>}
                        </TouchableOpacity>
                    </View>
                </View>
            </KeyboardAvoidingView>
        </Modal>
    );
}

function createStyles(colors: ThemeColors) {
    return StyleSheet.create({
        backdrop: {
            flex: 1,
            backgroundColor: 'rgba(0, 0, 0, 0.45)',
            justifyContent: 'center',
            padding: spacing.lg,
        },
        card: {
            backgroundColor: colors.surface,
            borderRadius: borderRadius.lg,
            padding: spacing.lg,
        },
        titleRow: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.sm,
            marginBottom: spacing.sm,
        },
        title: {
            fontSize: typography.h3.fontSize,
            fontWeight: '700',
            color: colors.text,
        },
        description: {
            fontSize: typography.bodySmall.fontSize,
            color: colors.text,
            lineHeight: 20,
            marginBottom: spacing.xs,
        },
        hint: {
            fontSize: typography.caption.fontSize,
            color: colors.textSecondary,
            marginBottom: spacing.md,
        },
        inputRow: {
            flexDirection: 'row',
            alignItems: 'center',
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: borderRadius.md,
            paddingHorizontal: spacing.md,
        },
        inputRowError: {
            borderColor: colors.error,
        },
        input: {
            flex: 1,
            fontSize: typography.h3.fontSize,
            color: colors.text,
            paddingVertical: spacing.sm,
        },
        unit: {
            fontSize: typography.body.fontSize,
            color: colors.textSecondary,
            marginLeft: spacing.sm,
        },
        errorText: {
            fontSize: typography.caption.fontSize,
            color: colors.error,
            marginTop: spacing.sm,
        },
        buttonRow: {
            flexDirection: 'row',
            gap: spacing.sm,
            marginTop: spacing.lg,
        },
        button: {
            flex: 1,
            alignItems: 'center',
            justifyContent: 'center',
            paddingVertical: spacing.sm + spacing.xs,
            borderRadius: borderRadius.md,
        },
        secondaryButton: {
            backgroundColor: colors.surfaceVariant,
        },
        primaryButton: {
            backgroundColor: colors.primary,
        },
        buttonDisabled: {
            opacity: 0.6,
        },
        secondaryText: {
            color: colors.text,
            fontWeight: '600',
        },
        primaryText: {
            color: '#FFFFFF',
            fontWeight: '600',
        },
    });
}
