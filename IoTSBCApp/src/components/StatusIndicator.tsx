import React, { useMemo } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { ConnectionState } from '../types';
import { spacing, borderRadius, typography, ThemeColors } from '../styles/theme';
import { useThemeColors } from '../hooks/useTheme';

interface StatusIndicatorProps {
    connection: ConnectionState;
}

export default function StatusIndicator({ connection }: StatusIndicatorProps) {
    const colors = useThemeColors();
    const styles = useMemo(() => createStyles(colors), [colors]);

    const getStatusColor = () => {
        switch (connection.status) {
            case 'connected':
                return '#10B981';
            case 'connecting':
                return '#F59E0B';
            case 'disconnected':
                return '#EF4444';
            default:
                return colors.textSecondary;
        }
    };

    const getStatusText = () => {
        switch (connection.status) {
            case 'connected':
                return '연결됨';
            case 'connecting':
                return '연결 중...';
            case 'disconnected':
                return '연결 안 됨';
            default:
                return '알 수 없음';
        }
    };

    const getStatusIcon = () => {
        switch (connection.status) {
            case 'connected':
                return 'bluetooth-connect';
            case 'connecting':
                return 'bluetooth-settings';
            case 'disconnected':
                return 'bluetooth-off';
            default:
                return 'bluetooth-off';
        }
    };

    const statusColor = getStatusColor();

    return (
        <View style={styles.container}>
            <View style={styles.mainStatus}>
                <View style={[styles.dot, { backgroundColor: statusColor }]} />
                <MaterialCommunityIcons
                    name={getStatusIcon()}
                    size={18}
                    color={statusColor}
                />
                <Text style={[styles.statusText, { color: statusColor }]}>
                    {getStatusText()}
                </Text>
            </View>
        </View>
    );
}

function createStyles(colors: ThemeColors) {
    return StyleSheet.create({
        container: {
            backgroundColor: colors.surface,
            borderRadius: borderRadius.md,
            padding: spacing.sm,
            paddingHorizontal: spacing.md,
        },
        mainStatus: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.xs,
        },
        dot: {
            width: 8,
            height: 8,
            borderRadius: 4,
        },
        statusText: {
            fontSize: typography.bodySmall.fontSize,
            fontWeight: '600',
        },
    });
}
