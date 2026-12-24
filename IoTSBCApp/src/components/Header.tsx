import React, { useMemo } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { spacing, typography, ThemeColors } from '../styles/theme';
import { useThemeColors } from '../hooks/useTheme';
import StatusIndicator from './StatusIndicator';
import { ConnectionState } from '../types';

interface HeaderAction {
    /** 아이콘 버튼일 때 아이콘 이름 (label과 둘 중 하나만 넘기면 됨) */
    icon?: string;
    /** 텍스트 버튼일 때 표시할 글자 (예: "편집") */
    label?: string;
    onPress: () => void;
    disabled?: boolean;
}

interface HeaderProps {
    title: string;
    subtitle?: string;
    connection?: ConnectionState;
    showBack?: boolean;
    onBackPress?: () => void;
    /** 오른쪽 버튼 1개 (기존 방식, 여전히 지원됨) */
    rightAction?: HeaderAction;
    /** 오른쪽 버튼 여러 개를 나란히 표시하고 싶을 때 (예: 편집 + 추가) */
    rightActions?: HeaderAction[];
}

export default function Header({
    title,
    subtitle,
    connection,
    showBack = false,
    onBackPress,
    rightAction,
    rightActions,
}: HeaderProps) {
    const insets = useSafeAreaInsets();
    const colors = useThemeColors();
    const styles = useMemo(() => createStyles(colors), [colors]);
    const actions = rightActions ?? (rightAction ? [rightAction] : []);

    return (
        <View style={[styles.container, { paddingTop: insets.top + spacing.sm }]}>
            <View style={styles.content}>
                <View style={styles.left}>
                    {showBack && (
                        <TouchableOpacity onPress={onBackPress} style={styles.backButton}>
                            <MaterialCommunityIcons name="arrow-left" size={24} color={colors.text} />
                        </TouchableOpacity>
                    )}
                    <View>
                        <Text style={styles.title}>{title}</Text>
                        {subtitle && <Text style={styles.subtitle}>{subtitle}</Text>}
                    </View>
                </View>

                <View style={styles.right}>
                    {connection && (
                        <StatusIndicator connection={connection} />
                    )}
                    {actions.map((action, index) => (
                        <TouchableOpacity
                            key={index}
                            onPress={action.onPress}
                            disabled={action.disabled}
                            style={[
                                action.label ? styles.actionButtonText : styles.actionButton,
                                action.disabled && styles.actionButtonDisabled,
                            ]}
                        >
                            {action.label ? (
                                <Text
                                    style={[
                                        styles.actionLabel,
                                        action.disabled && styles.actionLabelDisabled,
                                    ]}
                                >
                                    {action.label}
                                </Text>
                            ) : (
                                <MaterialCommunityIcons
                                    name={action.icon as any}
                                    size={24}
                                    color={action.disabled ? colors.textDisabled : colors.text}
                                />
                            )}
                        </TouchableOpacity>
                    ))}
                </View>
            </View>
        </View>
    );
}

function createStyles(colors: ThemeColors) {
    return StyleSheet.create({
        container: {
            backgroundColor: colors.surface,
            paddingHorizontal: spacing.md,
            paddingBottom: spacing.md,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
        },
        content: {
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
        },
        left: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.sm,
        },
        backButton: {
            padding: spacing.xs,
            marginLeft: -spacing.xs,
        },
        title: {
            fontSize: typography.h2.fontSize,
            fontWeight: '700',
            color: colors.text,
        },
        subtitle: {
            fontSize: typography.caption.fontSize,
            color: colors.textSecondary,
            marginTop: 2,
        },
        right: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.sm,
        },
        actionButton: {
            padding: spacing.sm,
            backgroundColor: colors.surfaceVariant,
            borderRadius: 12,
        },
        actionButtonDisabled: {
            opacity: 0.5,
        },
        actionButtonText: {
            paddingHorizontal: spacing.sm + 2,
            paddingVertical: spacing.sm,
            backgroundColor: colors.surfaceVariant,
            borderRadius: 12,
        },
        actionLabel: {
            fontSize: typography.bodySmall.fontSize,
            fontWeight: '600',
            color: '#6366F1',
        },
        actionLabelDisabled: {
            color: colors.textDisabled,
        },
    });
}
